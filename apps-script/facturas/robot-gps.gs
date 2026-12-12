/**
 * ROBOT GPS 24/7 → Shipping App (Harvest Tek México)
 *
 * Archivo aparte dentro del MISMO proyecto de Apps Script del puente de facturas
 * ("Shipping - Facturas puente"). Usa leerGpsVarios_() de facturas-puente.gs.
 *
 * Cada 10 min (activador de tiempo, corre aunque nadie tenga la app abierta):
 *   1. Lee de Firestore los camiones despachados de los últimos días con link GPS y sin llegada.
 *   2. Pide la última posición a Samsara / Geotab.
 *   3. CRUCE: igual que el robot de la app (lado EE.UU. y ≥ 0.8 km de la línea).
 *   4. LLEGADA: la unidad está dentro del círculo (geocerca) de su destino en DOS revisiones seguidas.
 *      La hora de llegada es la de la primera lectura dentro.
 *
 * Modos (documento config/robot, campo "modo", se cambia desde la app → 📍 Destinos):
 *   - "sombra"  (por defecto): solo anota lo que HABRÍA marcado (cruceSombra / llegadaSombra). No marca nada.
 *   - "real":   marca Cruce y Llegada y manda los avisos push.
 *   - "apagado": no hace nada.
 *
 * Escribe en Firestore con la cuenta de quien instala el activador (permiso de Google Cloud sobre el
 * proyecto shipping-e1aa4), no con las reglas de la app.
 *
 * Instalar: correr una vez instalarRobot() desde el editor. Quitar: quitarRobot().
 */

const FS_PROYECTO = 'shipping-e1aa4';
const FS_BASE = 'https://firestore.googleapis.com/v1/projects/' + FS_PROYECTO + '/databases/(default)/documents';
const RB_COL = 'programas';
const RB_TZ = 'America/Los_Angeles';          // misma hora que Mexicali
const RB_DIAS = 5;                            // camiones con fecha de carga de los últimos 5 días
const RB_MIN_CONFIRMA = 8 * 60 * 1000;        // 2ª revisión dentro de la geocerca al menos 8 min después
const RB_VIGENCIA_CRUCE = 3 * 3600 * 1000;    // posiciones de más de 3 h no cuentan para el cruce
const RB_VIGENCIA_LLEGADA = 12 * 3600 * 1000; // ni de más de 12 h para la llegada
const RB_GPS_CADA = 30 * 60 * 1000;           // la posición informativa se guarda máx. cada 30 min (ahorra lecturas)
const RB_RADIO_DEF = 500;                     // metros

// Catálogo inicial (se guarda en config/destinos la primera vez). Después se edita desde la app.
// claves: palabras que aparecen en la columna Destination de ventas. clientes: si se indica, solo aplica a esos clientes.
const RB_DESTINOS_INICIALES = [
  // Fresh Express Salinas tiene dos puntos válidos: la planta (dirección de los BOL) y su cooler, donde casi siempre los mandan.
  { id: 'fex-salinas-planta', nombre: 'Fresh Express Salinas (planta)', dir: '900 E Blanco Rd, Salinas, CA 93901', lat: 36.6514837, lng: -121.6366717, geoTipo: 'ROOFTOP', claves: ['salinas'], clientes: ['fresh express'], radio: 500 },
  { id: 'fex-salinas-cooler', nombre: 'Fresh Express Salinas (cooler)', dir: '', lat: 36.646571423876175, lng: -121.63515698312104, geoTipo: 'MANUAL', claves: ['salinas'], clientes: ['fresh express'], radio: 500 },
  { id: 'fex-yuma', nombre: 'Fresh Express Yuma', dir: 'Cattle Dr, Yuma, AZ 85365', lat: 32.735551351580696, lng: -114.5231683680081, geoTipo: 'MANUAL', claves: ['yuma'], clientes: ['fresh express'], radio: 500 },
  // Legacy y Azzopardi están en el mismo predio (puertas contiguas) y los choferes se confunden: radios amplios aunque se enciman.
  { id: 'legacy-yuma', nombre: 'Legacy Cooling Yuma', dir: '3773 E 43rd St, Yuma, AZ 85365', lat: 32.648932, lng: -114.570178, geoTipo: 'ROOFTOP', claves: ['legacy'], clientes: [], radio: 400 },
  { id: 'ayc-yuma', nombre: 'Azzopardi Yuma Cooling (Martori)', dir: '3841 E 43rd St, Yuma, AZ 85365', lat: 32.6488392, lng: -114.5685114, geoTipo: 'ROOFTOP', claves: ['ayc', 'azzopardi'], clientes: [], radio: 400 },
  { id: 'bsk-oxnard', nombre: 'Boskovich Oxnard', dir: '711 Diaz Ave, Oxnard, CA 93030', lat: 34.1941534, lng: -119.1683342, geoTipo: 'ROOFTOP', claves: ['oxnard'], clientes: [], radio: 500 },
  { id: 'bal-fresno', nombre: 'Baloian Fresno', dir: '446 N Blythe Ave, Fresno, CA 93706', lat: 36.7438248, lng: -119.869684, geoTipo: 'ROOFTOP', claves: ['fresno'], clientes: [], radio: 500 },
  { id: 'omf-coachella', nombre: 'Ocean Mist Coachella', dir: '', lat: 33.66889512577157, lng: -116.15277142432156, geoTipo: 'MANUAL', claves: ['coachella'], clientes: [], radio: 500 },
  { id: 'bal-thermal', nombre: 'Baloian Thermal', dir: '', lat: 33.62987209275085, lng: -116.12855397210242, geoTipo: 'MANUAL', claves: ['thermal'], clientes: [], radio: 500 }
];

// ══ Activador ══
function instalarRobot() {
  quitarRobot();
  ScriptApp.newTrigger('robotGps').timeBased().everyMinutes(10).create();
  console.log('Robot instalado: corre cada 10 minutos. Modo actual: ' + ((fsGet_('config/robot') || {}).modo || 'sombra'));
}
function quitarRobot() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'robotGps') ScriptApp.deleteTrigger(t); });
}

// ══ PRUEBAS desde el editor ══
// 1) Revisa que el script pueda leer y escribir en Firestore.
function probarFirestore() {
  const r = fsGet_('config/robot');
  console.log('Lectura OK. config/robot = ' + JSON.stringify(r));
  fsPatch_('config/robot', { prueba: new Date().toISOString() });
  console.log('Escritura OK (campo "prueba" en config/robot).');
}
// 2) Ubica los destinos (geocodifica las direcciones) y muestra un link de mapa por cada uno.
function revisarDestinos() {
  const lista = cargarDestinos_();
  lista.forEach(function (d) {
    console.log((d.lat ? '✅ ' : '⚠️ ') + d.nombre + ' | ' + (d.dir || '(sin dirección)') + ' | radio ' + (d.radio || RB_RADIO_DEF) + ' m' +
      (d.lat ? ' | https://www.google.com/maps?q=' + d.lat + ',' + d.lng + ' | precisión: ' + (d.geoTipo || 'manual') : ''));
  });
}
// Reemplaza el catálogo guardado (config/destinos) por RB_DESTINOS_INICIALES. Después los cambios se hacen en la app → 📍 Destinos.
function reiniciarDestinos() {
  fsPatch_('config/destinos', { lista: RB_DESTINOS_INICIALES, actualizado: new Date().toISOString(), actualizadoPor: 'reiniciarDestinos' });
  console.log('Catálogo cargado: ' + RB_DESTINOS_INICIALES.length + ' destinos');
  revisarDestinos();
}
// 3) Una corrida del robot con el detalle en el registro (no cambia el modo).
function probarRobot() { robotGps(true); }

// ══ El robot ══
function robotGps(detalle) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  const ahora = Date.now();
  const res = { revisados: 0, cruces: 0, llegadas: 0, vencidos: 0, errores: 0, sinDestino: 0 };
  const log = function (s) { if (detalle) console.log(s); };
  try {
    const cfg = fsGet_('config/robot') || {};
    const modo = cfg.modo || 'sombra';
    if (modo === 'apagado') { log('Robot apagado'); return; }
    const destinos = cargarDestinos_();
    const desde = Utilities.formatDate(new Date(ahora - RB_DIAS * 86400000), RB_TZ, 'yyyy-MM-dd');
    const docs = fsQuery_(RB_COL, [['despachado', 'EQUAL', true], ['fecha', 'GREATER_THAN_OR_EQUAL', desde]]);
    const lista = docs.filter(function (c) {
      if (c.eliminado || c.entregado || !c.linkGps) return false;
      if (c.llegadaQuitada && c.cruceListo) return false; // quitaron la llegada a mano: el robot ya no la pone
      return modo === 'real' || !(c.llegadaSombra && c.cruceListo);
    });
    log(docs.length + ' despachados desde ' + desde + ', ' + lista.length + ' por vigilar (modo ' + modo + ')');
    if (!lista.length) { estado_(modo, res, ahora); return; }
    const pos = {};
    leerGpsVarios_(lista.map(function (c) { return String(c.linkGps).trim(); }).filter(function (x, i, a) { return a.indexOf(x) === i; }))
      .forEach(function (p) { pos[p.link] = p; });
    lista.forEach(function (c) {
      res.revisados++;
      try { revisarCamion_(c, pos[String(c.linkGps).trim()], destinos, modo, ahora, res, log); }
      catch (e) { res.errores++; console.warn('camión ' + c._id + ': ' + e); }
    });
    estado_(modo, res, ahora);
  } catch (e) {
    console.warn('robot: ' + e);
    try { fsPatch_('config/robot', { ultima: new Date(ahora).toISOString(), error: String(e.message || e).slice(0, 300) }); } catch (e2) {}
  } finally { lock.releaseLock(); }
}

function estado_(modo, res, ahora) {
  fsPatch_('config/robot', {
    ultima: new Date(ahora).toISOString(), error: '',
    resumen: modo + ' · ' + res.revisados + ' vigilados · ' + res.cruces + ' cruces · ' + res.llegadas + ' llegadas' +
      (res.vencidos ? ' · ' + res.vencidos + ' links vencidos' : '') + (res.sinDestino ? ' · ' + res.sinDestino + ' sin destino ubicado' : '') +
      (res.errores ? ' · ' + res.errores + ' errores' : '')
  });
}

function revisarCamion_(c, p, destinos, modo, ahora, res, log) {
  const real = modo === 'real';
  const so = soDe_(c).join('/') || c._id;
  const u = {};
  const estadoLink = !p ? 'error' : p.ok ? 'ok' : (p.vencido ? 'vencido' : 'error');
  if (estadoLink === 'vencido') res.vencidos++;
  const dest = destinoDe_(c, destinos, p);
  if (!dest) res.sinDestino++;
  let info = { t: 0, link: estadoLink, at: ahora, destino: dest ? dest.nombre : '' };
  let dentro = false, cruzo = false;
  if (p && p.ok && isFinite(p.lat) && isFinite(p.lng)) {
    const kmF = kmEnEU_(p.lat, p.lng);
    const dir = ' ' + String(p.dir || '') + ' ';
    const enMX = /,\s*(BCN|SON|B\.?C\.?|SONORA|BAJA CALIFORNIA)\s*,/i.test(dir);
    const enEU = /,\s*(CA|AZ|CALIFORNIA|ARIZONA)\s*,/i.test(dir);
    const edad = p.t ? ahora - p.t : 0;
    cruzo = edad < RB_VIGENCIA_CRUCE && !enMX && (kmF >= 0.8 || (enEU && kmF >= 0.3));
    info = { t: p.t || 0, lat: p.lat, lng: p.lng, dir: String(p.dir || '').slice(0, 120), kmFrontera: r1_(kmF), link: estadoLink, at: ahora, destino: dest ? dest.nombre : '' };
    if (dest && dest.lat) {
      const km = haversine_(p.lat, p.lng, dest.lat, dest.lng);
      info.kmDest = r1_(km);
      dentro = edad < RB_VIGENCIA_LLEGADA && km * 1000 <= (Number(dest.radio) || RB_RADIO_DEF);
      if (dentro) cruzo = true; // si ya está en el destino, ya cruzó
    }
  }
  log('SO ' + so + ' | ' + c.transportista + ' | link ' + estadoLink + (info.dir ? ' | ' + info.dir : '') +
    (info.kmDest !== undefined ? ' | faltan ' + info.kmDest + ' km a ' + info.destino : dest ? ' | ' + dest.nombre + ' sin ubicar' : ' | destino no reconocido'));

  // ── Cruce ──
  if (cruzo && !c.cruceListo) {
    // Si lo vemos por primera vez ya en el destino (p. ej. el link se pegó tarde), la hora de cruce no se conoce:
    // se usa la que anotó el modo sombra, si hay; si no, la de la lectura, marcada como aproximada.
    const aprox = dentro && !(c.cruceSombra && c.cruceSombra.hora);
    const hora = (dentro && c.cruceSombra && c.cruceSombra.hora) || hhmm_(p.t || ahora);
    if (real) { u.cruceListo = true; u.horaCruce = hora; u.cruceAuto = true; u.cruceAprox = aprox; u.linkGpsEstado = 'ok'; c._avisoCruce = hora; res.cruces++; }
    else if (!c.cruceSombra) { u.cruceSombra = { t: p.t || ahora, hora: hora }; res.cruces++; }
  }
  // ── Llegada (dos revisiones dentro de la geocerca) ──
  if (dentro && !c.llegadaQuitada) {
    const pre = c.llegadaPre;
    if (pre && pre.destino === dest.id && ahora - (pre.at || 0) >= RB_MIN_CONFIRMA) {
      const t = pre.t || p.t || ahora;
      const marca = { t: t, fecha: ymd_(t), hora: hhmm_(t), destino: dest.nombre };
      if (real) {
        u.entregado = true; u.entregadoFecha = marca.fecha; u.entregadoHora = marca.hora; u.entregadoPor = 'gps';
        u.llegadaAuto = true; u.llegadaDestino = dest.nombre; c._avisoLlegada = marca; res.llegadas++;
      } else if (!c.llegadaSombra) { u.llegadaSombra = marca; res.llegadas++; }
    } else if (!pre || pre.destino !== dest.id) {
      u.llegadaPre = { t: p.t || ahora, at: ahora, destino: dest.id };
    }
  } else if (c.llegadaPre) {
    u.llegadaPre = null; // salió antes de confirmar (pasó cerca)
  }
  // ── Información para la app (faltan X km), sin escribir de más ──
  const g = c.gpsRobot || {};
  if (Object.keys(u).length || g.link !== info.link || ahora - (g.at || 0) >= RB_GPS_CADA ||
      (info.kmDest !== undefined && Math.abs((g.kmDest || 0) - info.kmDest) >= 25)) u.gpsRobot = info;
  if (real && estadoLink !== (c.linkGpsEstado || '') && estadoLink !== 'error' && !u.linkGpsEstado) u.linkGpsEstado = estadoLink;
  if (!Object.keys(u).length) return;
  const ok = fsPatch_(RB_COL + '/' + c._id, u, c._updateTime);
  if (!ok) { log('  (el camión cambió mientras se revisaba; se reintenta en la siguiente corrida)'); return; }
  if (c._avisoCruce) avisar_('cruce', c, c._avisoCruce);
  if (c._avisoLlegada) avisar_('llegada', c, c._avisoLlegada.hora, c._avisoLlegada.destino);
}

// ══ Destinos ══
function cargarDestinos_() {
  const doc = fsGet_('config/destinos');
  let lista = doc && doc.lista;
  let cambio = false;
  if (!lista) { lista = JSON.parse(JSON.stringify(RB_DESTINOS_INICIALES)); cambio = true; }
  lista.forEach(function (d) {
    if (d.dir && !(isFinite(d.lat) && d.lat) && !d.geoError) {
      try {
        const g = Maps.newGeocoder().setRegion('us').geocode(d.dir);
        const r = (g.results || [])[0];
        if (r) { d.lat = r.geometry.location.lat; d.lng = r.geometry.location.lng; d.geoTipo = r.geometry.location_type; d.geoDir = r.formatted_address; d.geoError = ''; }
        else d.geoError = g.status || 'sin resultado';
      } catch (e) { d.geoError = String(e.message || e).slice(0, 120); }
      cambio = true;
    }
  });
  if (cambio) fsPatch_('config/destinos', { lista: lista, actualizado: new Date().toISOString(), actualizadoPor: 'robot' });
  return lista;
}

function norm_(s) { return String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim(); }

// Busca el destino del camión en el catálogo: la clave más larga que aparezca en "destino" de sus órdenes
// (y que el cliente coincida, si el destino lo restringe). Si varios puntos empatan (p. ej. planta y cooler de
// Fresh Express Salinas), cualquiera vale: se usa el más cercano a la unidad.
function destinoDe_(c, destinos, p) {
  const t = destinosDe_(c, destinos);
  if (t.length < 2 || !p || !isFinite(p.lat)) return t[0] || null;
  const ub = t.filter(function (d) { return isFinite(d.lat) && d.lat; });
  if (!ub.length) return t[0];
  ub.sort(function (a, b) { return haversine_(p.lat, p.lng, a.lat, a.lng) - haversine_(p.lat, p.lng, b.lat, b.lng); });
  return ub[0];
}
function destinosDe_(c, destinos) {
  let mejor = [], largo = 0;
  (c.ordenes || []).forEach(function (o) {
    const dn = norm_(o.destino), cl = norm_(o.cliente);
    if (!dn) return;
    destinos.forEach(function (d) {
      if (d.activo === false) return;
      if ((d.clientes || []).length && !d.clientes.some(function (x) { return x && cl.indexOf(norm_(x)) >= 0; })) return;
      (d.claves || []).forEach(function (k) {
        k = norm_(k);
        if (!k || dn.indexOf(k) < 0) return;
        if (k.length > largo) { mejor = [d]; largo = k.length; }
        else if (k.length === largo && mejor.indexOf(d) < 0) mejor.push(d);
      });
    });
  });
  return mejor;
}

// ══ Avisos push (mismo /api/notificar de la app, con la llave del robot) ══
function avisar_(ev, c, hora, destino) {
  const llave = PropertiesService.getScriptProperties().getProperty('ROBOT_KEY');
  if (!llave) { console.log('Sin ROBOT_KEY: no se manda aviso de ' + ev); return; }
  try {
    const subs = fsQuery_('suscripciones', []).filter(function (s) {
      return s.sub && s.sub.endpoint && (!s.eventos || s.eventos[ev] !== false); // "llegada" viene activo si el dispositivo no lo ha desmarcado
    });
    if (!subs.length) return;
    const ords = c.ordenes || [];
    const uniq = function (a) { return a.filter(function (x, i) { return x && a.indexOf(x) === i; }); };
    const cli = uniq(ords.map(function (o) { return o.cliente; })).join(' / ');
    const dst = destino || uniq(ords.map(function (o) { return o.destino; })).join(' / ');
    const so = soDe_(c).join(', ');
    const titulo = ev === 'llegada' ? '🏁 Llegó · SO ' + so : '🛰 Cruzó · SO ' + so;
    const cuerpo = [cli + (dst ? ' → ' + dst : ''), [c.transportista, ev === 'cruce' && c.puertoCruce ? 'por ' + c.puertoCruce : ''].filter(String).join(' · '), hora].filter(String).join('\n');
    const r = UrlFetchApp.fetch(APP_URL + 'api/notificar', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ robotKey: llave, titulo: titulo, cuerpo: cuerpo, tag: ev + '-' + c._id, subs: subs.map(function (s) { return s.sub; }) })
    });
    const j = JSON.parse(r.getContentText() || '{}');
    if (!j.ok) { console.warn('aviso ' + ev + ': ' + j.error); return; }
    (j.vencidos || []).forEach(function (ep) {
      const s = subs.filter(function (x) { return x.sub.endpoint === ep; })[0];
      if (s) try { fsDelete_('suscripciones/' + s._id); } catch (e) {}
    });
  } catch (e) { console.warn('aviso ' + ev + ': ' + e); }
}

// ══ Frontera (igual que la app) ══
const RB_FRONTERA = {
  ca: [[32.5342, -117.1236], [32.7183, -114.7194]],
  rio: [[32.4939, -114.8131], [32.7183, -114.7194]],
  az: [[32.4939, -114.8131], [31.3322, -111.0747]]
};
function v3_(lat, lng) { const a = lat * Math.PI / 180, b = lng * Math.PI / 180; return [Math.cos(a) * Math.cos(b), Math.cos(a) * Math.sin(b), Math.sin(a)]; }
function gDist_(lat, lng, A, B) {
  const a = v3_(A[0], A[1]), b = v3_(B[0], B[1]);
  const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], L = Math.hypot(n[0], n[1], n[2]), p = v3_(lat, lng);
  return Math.asin((p[0] * n[0] + p[1] * n[1] + p[2] * n[2]) / L) * 6371;
}
function kmEnEU_(lat, lng) {
  const F = RB_FRONTERA;
  if (lat > F.ca[1][0] || lng < F.rio[0][1]) return gDist_(lat, lng, F.ca[0], F.ca[1]);
  if (lng > F.rio[1][1] || lat < F.rio[0][0]) return gDist_(lat, lng, F.az[0], F.az[1]);
  return -gDist_(lat, lng, F.rio[0], F.rio[1]);
}
function haversine_(a, b, c, d) {
  const R = 6371, r = Math.PI / 180, x = Math.sin((c - a) * r / 2), y = Math.sin((d - b) * r / 2);
  return 2 * R * Math.asin(Math.sqrt(x * x + Math.cos(a * r) * Math.cos(c * r) * y * y));
}
function r1_(x) { return Math.round(x * 10) / 10; }
function ymd_(t) { return Utilities.formatDate(new Date(t), RB_TZ, 'yyyy-MM-dd'); }
function hhmm_(t) { return Utilities.formatDate(new Date(t), RB_TZ, 'HH:mm'); }
function soDe_(c) {
  const s = {};
  (c.ordenes || []).forEach(function (o) { (String(o.qt || '').match(/\d{6}/g) || []).forEach(function (x) { s[x] = 1; }); });
  return Object.keys(s);
}

// ══ Firestore (API REST con la cuenta del script) ══
function fsHdr_() { return { Authorization: 'Bearer ' + ScriptApp.getOAuthToken(), 'X-Goog-User-Project': FS_PROYECTO }; }
function fsErr_(r, que) {
  let m = r.getContentText();
  try { m = JSON.parse(m).error.message; } catch (e) {}
  if (r.getResponseCode() === 403) m += ' — revisa que la cuenta del script sea Editor del proyecto ' + FS_PROYECTO + ' en Firebase (Usuarios y permisos).';
  return new Error(que + ' HTTP ' + r.getResponseCode() + ': ' + String(m).slice(0, 300));
}
function fsGet_(ruta) {
  const r = UrlFetchApp.fetch(FS_BASE + '/' + ruta, { headers: fsHdr_(), muteHttpExceptions: true });
  if (r.getResponseCode() === 404) return null;
  if (r.getResponseCode() !== 200) throw fsErr_(r, 'leer ' + ruta);
  return fsDoc_(JSON.parse(r.getContentText()));
}
// filtros: [[campo, 'EQUAL'|'GREATER_THAN_OR_EQUAL'|..., valor], ...]
function fsQuery_(coleccion, filtros) {
  const fs = filtros.map(function (f) { return { fieldFilter: { field: { fieldPath: f[0] }, op: f[1], value: fsVal_(f[2]) } }; });
  const q = { from: [{ collectionId: coleccion }] };
  if (fs.length === 1) q.where = fs[0];
  else if (fs.length > 1) q.where = { compositeFilter: { op: 'AND', filters: fs } };
  const r = UrlFetchApp.fetch(FS_BASE + ':runQuery', {
    method: 'post', contentType: 'application/json', headers: fsHdr_(), muteHttpExceptions: true,
    payload: JSON.stringify({ structuredQuery: q })
  });
  if (r.getResponseCode() !== 200) throw fsErr_(r, 'consultar ' + coleccion);
  return JSON.parse(r.getContentText()).filter(function (x) { return x.document; }).map(function (x) { return fsDoc_(x.document); });
}
// Actualiza solo los campos indicados. Con updateTime, solo si el documento no cambió desde que se leyó (regresa false si cambió).
function fsPatch_(ruta, campos, updateTime) {
  const qs = Object.keys(campos).map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); });
  if (updateTime) qs.push('currentDocument.updateTime=' + encodeURIComponent(updateTime));
  const fields = {};
  Object.keys(campos).forEach(function (k) { fields[k] = fsVal_(campos[k]); });
  const r = UrlFetchApp.fetch(FS_BASE + '/' + ruta + '?' + qs.join('&'), {
    method: 'patch', contentType: 'application/json', headers: fsHdr_(), muteHttpExceptions: true,
    payload: JSON.stringify({ fields: fields })
  });
  if (r.getResponseCode() === 200) return true;
  if (updateTime && (r.getResponseCode() === 400 || r.getResponseCode() === 409) && /FAILED_PRECONDITION|precondition/i.test(r.getContentText())) return false;
  throw fsErr_(r, 'guardar ' + ruta);
}
function fsDelete_(ruta) {
  UrlFetchApp.fetch(FS_BASE + '/' + ruta, { method: 'delete', headers: fsHdr_(), muteHttpExceptions: true });
}
function fsDoc_(d) {
  const o = fsObj_(d.fields || {});
  o._id = d.name.split('/').pop();
  o._updateTime = d.updateTime;
  return o;
}
function fsObj_(fields) { const o = {}; Object.keys(fields).forEach(function (k) { o[k] = fsDe_(fields[k]); }); return o; }
function fsDe_(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('nullValue' in v) return null;
  if ('timestampValue' in v) return v.timestampValue;
  if ('mapValue' in v) return fsObj_(v.mapValue.fields || {});
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsDe_);
  return null;
}
function fsVal_(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === 'boolean') return { booleanValue: x };
  if (typeof x === 'number') return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (typeof x === 'string') return { stringValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(fsVal_) } };
  const f = {};
  Object.keys(x).forEach(function (k) { if (k.charAt(0) !== '_') f[k] = fsVal_(x[k]); });
  return { mapValue: { fields: f } };
}
