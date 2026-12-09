/**
 * AUTOMATIZACIÓN DE ENVÍO DE BOLs - Harvest Tek de México
 * Hoja: Control de Embarques (pestañas "Embarques" y "Directorio")
 *
 * Flujo:
 *  1. sincronizarCorreosConSheet (cada 5 min): busca SOLO los correos con "CRUCE" en el asunto
 *     (ej. "SO# 104571 PARA CRUCE POR MEXICALI") que traen el Bill of Lading adjunto.
 *     Identifica el cliente con el nombre/palabras clave del Directorio, buscándolos en el
 *     PDF del BOL (Destination y descripción) y en el DESTINO del correo.
 *     - Un solo cliente coincide  -> fila "Pendiente".
 *     - Varios coinciden (ej. Legacy Cooling = Ed Given o Freshway) -> fila "Revisar cliente":
 *       eliges el cliente en la columna C y se llenan los destinatarios solos.
 *     - Ninguno coincide (cliente no confirmado) -> se ignora.
 *  2. Tú marcas la casilla "APROBAR ENVÍO" cuando el camión ya va en camino.
 *  3. alEditarHoja (activador al editar): envía el correo al cliente con el BOL y el
 *     Shipping Register y marca la fila como "Enviado".
 *
 *  4. ENVÍO AL DESPACHAR DESDE LA APP (Shipping app):
 *     La app avisa a este script (aplicación web, doPost) cuando se despacha un camión.
 *     El despacho se anota en la pestaña "Despachos app" y, pasados GRACIA_MIN minutos,
 *     la revisión de cada 5 min marca APROBAR ENVÍO y manda el correo (función
 *     procesarDespachosApp_, que corre al final de sincronizarCorreosConSheet).
 *     - "Revisar cliente" o "Actualizado (Revisar)": NO se envía; Luis revisa y marca la casilla.
 *     - Si el BOL todavía no llega, se queda "Esperando BOL" y se envía cuando se detecte (máx. 48 h).
 *     - Modo (menú 🚚 BOLs): prueba = solo le llega a Luis; sombra = no envía, solo anota
 *       "se habría enviado"; real = envía al cliente. Por defecto: sombra.
 *     La casilla manual sigue funcionando igual.
 *
 * Primera vez: menú "🚚 BOLs" > "Instalar activadores" (pide autorización una sola vez).
 */

// ===================== CONFIGURACIÓN =====================
const CONFIG = {
  HOJA_EMBARQUES: 'Embarques',
  HOJA_DIRECTORIO: 'Directorio',
  HOJA_ENTREGAS: 'Entregas',
  // Solo correos con "cruce" en el asunto y PDF adjunto, de los últimos 3 días
  BUSQUEDA_GMAIL: 'subject:cruce has:attachment filename:pdf newer_than:3d',
  MAX_HILOS: 30,
  HOJA_DESPACHOS: 'Despachos app',
  GRACIA_MIN: 10,        // minutos entre el despacho en la app y el envío (para poder cancelar)
  ESPERA_BOL_H: 48,      // horas que se espera un BOL que no ha llegado
  SEGUIMIENTO_H: 72,     // horas que se sigue revisando un despacho en "Revisar" o "Error"
  // Login de la app (mismo proyecto de Firebase que los puentes de ventas y facturas)
  FIREBASE_API_KEY: 'AIzaSyCy_vgYncZv48qTf5sPXgZeRdOSu_CgUE8',
  APP_URL: 'https://shippingapp-eight.vercel.app/',
  DOMINIOS: ['harvesttekmex.com', 'sfcos.com'],
  NOMBRE_REMITENTE: 'Luis Miguel Rojas',
  FIRMA: '--\nLuis Miguel Rojas\nShipping\nlrojas@harvesttekmex.com\nMobile: +52 (419) 156-0469\nWork: +526861042505'
};

// Columnas de la pestaña Embarques (1 = A)
const COL = {
  FECHA: 1, ORDEN: 2, CLIENTE: 3, DESTINATARIOS: 4, ADJUNTOS: 5,
  APROBAR: 6, ESTATUS: 7, FECHA_ENVIO: 8, ID_MENSAJE: 9
};

// ===================== MENÚ Y ACTIVADORES =====================
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🚚 BOLs')
    .addItem('Buscar BOLs nuevos ahora', 'sincronizarCorreosConSheet')
    .addItem('Enviar filas aprobadas pendientes', 'despacharCorreosAprobados')
    .addItem('Probar lectura de BOLs (últimos 7 días)', 'probarLecturaBOL')
    .addSeparator()
    .addSubMenu(SpreadsheetApp.getUi().createMenu('Envío al despachar (app)')
      .addItem('Ver modo actual', 'verModoEnvio')
      .addItem('Modo PRUEBA (solo me llega a mí)', 'modoPrueba')
      .addItem('Modo SOMBRA (no envía, solo anota)', 'modoSombra')
      .addItem('Modo REAL (envía al cliente)', 'modoReal')
      .addSeparator()
      .addItem('Procesar despachos ahora', 'procesarDespachosAhora'))
    .addSeparator()
    .addItem('Instalar activadores', 'instalarActivadores')
    .addToUi();
}

/** Ejecutar UNA vez. Crea el activador de cada 5 min y el de "al editar". */
function instalarActivadores() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ScriptApp.getProjectTriggers().forEach(t => {
    const f = t.getHandlerFunction();
    if (['sincronizarCorreosConSheet', 'alEditarHoja', 'despacharCorreosAprobados'].includes(f)) {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('sincronizarCorreosConSheet').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('alEditarHoja').forSpreadsheet(ss).onEdit().create();
  ss.toast('Activadores instalados: búsqueda cada 5 min y envío al marcar la casilla.', 'BOLs', 8);
}

// ===================== 1. DETECCIÓN DE BOLs =====================
function sincronizarCorreosConSheet() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const hoja = ss.getSheetByName(CONFIG.HOJA_EMBARQUES);
    const directorio = cargarDirectorio_(ss);
    if (!hoja || directorio.length === 0) {
      Logger.log('Faltan las pestañas o el Directorio está vacío.');
      return;
    }

    const miCorreo = Session.getEffectiveUser().getEmail().toLowerCase();
    const omitidos = cargarOmitidos_(directorio);
    const filas = mapaOrdenes_(hoja);
    const hilos = GmailApp.search(CONFIG.BUSQUEDA_GMAIL, 0, CONFIG.MAX_HILOS);

    hilos.forEach(hilo => {
      try {
        const mensaje = ultimoMensajeConBOL_(hilo, miCorreo);
        if (!mensaje) return;

        const orden = numeroOrden_(mensaje.getSubject());
        if (!orden) return;
        const idMensaje = mensaje.getId();
        const pdfs = adjuntosBOL_(mensaje);
        const nombresAdjuntos = pdfs.map(a => a.getName()).join(' | ');

        // ¿La orden ya está en la hoja?
        const fila = filas[orden];
        if (fila) {
          const estatus = String(hoja.getRange(fila, COL.ESTATUS).getValue());
          const idActual = String(hoja.getRange(fila, COL.ID_MENSAJE).getValue());
          if (estatus.indexOf('Enviado') === 0 || idActual === idMensaje) return;
          // Llegó un BOL corregido antes de enviar: se actualiza y se desmarca la casilla
          hoja.getRange(fila, COL.ADJUNTOS).setValue(nombresAdjuntos);
          hoja.getRange(fila, COL.APROBAR).setValue(false);
          hoja.getRange(fila, COL.ESTATUS).setValue('Actualizado (Revisar)');
          hoja.getRange(fila, COL.ID_MENSAJE).setValue(idMensaje);
          return;
        }

        if (omitidos[idMensaje]) return;

        // Si ya enviaste esta orden a mano, no se agrega
        if (yaEnviadaManual_(orden)) {
          omitidos[idMensaje] = Date.now();
          return;
        }

        // Detectar cliente leyendo el PDF del BOL y el DESTINO del correo
        const bol = pdfs.filter(a => a.getName().toLowerCase().indexOf('bill of lading') !== -1)[0];
        const res = detectarCliente_(bol, mensaje.getPlainBody(), directorio);
        if (res.candidatos.length === 0) {
          Logger.log('Orden ' + orden + ' omitida: ningún cliente del Directorio coincide.');
          omitidos[idMensaje] = Date.now();
          return;
        }

        const unico = res.candidatos.length === 1 ? res.candidatos[0] : null;
        hoja.appendRow([new Date(), orden,
                        unico ? unico.nombre : res.candidatos.map(c => c.nombre).join(' / ') + ' ?',
                        unico ? unico.correos : '',
                        nombresAdjuntos, false,
                        unico ? 'Pendiente' : 'Revisar cliente', '', idMensaje]);
        const nueva = hoja.getLastRow();
        hoja.getRange(nueva, COL.APROBAR).insertCheckboxes();
        hoja.getRange(nueva, COL.ORDEN).setNumberFormat('@').setValue(orden);
        filas[orden] = nueva;
      } catch (err) {
        Logger.log('Error en hilo ' + hilo.getId() + ': ' + err.message);
      }
    });

    guardarOmitidos_(omitidos);
  } finally {
    lock.releaseLock();
  }
  // Después de detectar BOLs nuevos: enviar los de camiones ya despachados en la app
  try { procesarDespachosApp_(); } catch (err) { Logger.log('Despachos app: ' + err.message); }
}

// ===================== 2. ENVÍO AL MARCAR LA CASILLA =====================
/** Activador instalable "al editar": envía en cuanto se marca APROBAR ENVÍO. */
function alEditarHoja(e) {
  if (!e || !e.range) return;
  const r = e.range;
  const hoja = r.getSheet();
  if (hoja.getName() !== CONFIG.HOJA_EMBARQUES) return;
  if (r.getNumColumns() !== 1 || r.getNumRows() !== 1 || r.getRow() < 2) return;

  // Elegiste el cliente en la columna C: se llenan los destinatarios
  if (r.getColumn() === COL.CLIENTE) {
    const item = cargarDirectorio_(hoja.getParent()).filter(d => d.nombre === String(r.getValue()).trim())[0];
    if (!item) return;
    const estatus = String(hoja.getRange(r.getRow(), COL.ESTATUS).getValue());
    if (estatus.indexOf('Enviado') === 0) return;
    hoja.getRange(r.getRow(), COL.DESTINATARIOS).setValue(item.correos);
    if (estatus === 'Revisar cliente') hoja.getRange(r.getRow(), COL.ESTATUS).setValue('Pendiente');
    return;
  }

  if (r.getColumn() !== COL.APROBAR || r.getValue() !== true) return;
  enviarFila_(hoja, r.getRow());
}

/** Respaldo manual (menú): envía todas las filas marcadas que no se han enviado. */
function despacharCorreosAprobados() {
  const hoja = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(CONFIG.HOJA_EMBARQUES);
  if (!hoja) return;
  const datos = hoja.getDataRange().getValues();
  for (let i = 1; i < datos.length; i++) {
    const estatus = String(datos[i][COL.ESTATUS - 1]);
    if (datos[i][COL.APROBAR - 1] === true && estatus.indexOf('Enviado') !== 0) {
      enviarFila_(hoja, i + 1);
    }
  }
}

function enviarFila_(hoja, fila) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    enviarFilaInterno_(hoja, fila);
  } finally {
    lock.releaseLock();
  }
}

/** Envía una fila (quien la llama ya tiene el candado). */
function enviarFilaInterno_(hoja, fila) {
  try {
    const valores = hoja.getRange(fila, 1, 1, COL.ID_MENSAJE).getValues()[0];
    const estatus = String(valores[COL.ESTATUS - 1]);
    const correos = String(valores[COL.DESTINATARIOS - 1]).trim();
    const idMensaje = String(valores[COL.ID_MENSAJE - 1]).trim();

    if (estatus.indexOf('Enviado') === 0) return; // nunca enviar dos veces
    if (estatus === 'Revisar cliente') {
      hoja.getRange(fila, COL.APROBAR).setValue(false);
      try { SpreadsheetApp.getActiveSpreadsheet().toast('Primero elige el cliente en la columna C.', 'BOLs', 6); } catch (e) {}
      return;
    }
    if (!idMensaje || !correos) {
      hoja.getRange(fila, COL.ESTATUS).setValue('Error: falta ID de mensaje o destinatarios');
      hoja.getRange(fila, COL.APROBAR).setValue(false);
      return;
    }

    hoja.getRange(fila, COL.ESTATUS).setValue('Enviando...');
    SpreadsheetApp.flush();

    const c = prepararCorreo_(valores);
    GmailApp.sendEmail(c.correos, c.asunto, c.cuerpo, {
      attachments: c.adjuntos,
      name: CONFIG.NOMBRE_REMITENTE
    });

    hoja.getRange(fila, COL.ESTATUS).setValue('Enviado');
    hoja.getRange(fila, COL.FECHA_ENVIO).setValue(new Date());
  } catch (err) {
    hoja.getRange(fila, COL.ESTATUS).setValue('Error: ' + err.message);
    hoja.getRange(fila, COL.APROBAR).setValue(false);
  }
}

/** Arma destinatarios, asunto, cuerpo y adjuntos de una fila (no envía nada). */
function prepararCorreo_(valores) {
  const orden = String(valores[COL.ORDEN - 1]).trim();
  const correos = String(valores[COL.DESTINATARIOS - 1]).trim();
  const idMensaje = String(valores[COL.ID_MENSAJE - 1]).trim();
  const cliente = String(valores[COL.CLIENTE - 1]).trim();

  const mensaje = GmailApp.getMessageById(idMensaje);
  const adjuntos = adjuntosBOL_(mensaje);
  const tieneBOL = adjuntos.some(a => a.getName().toLowerCase().indexOf('bill of lading') !== -1);
  const tieneShipping = adjuntos.some(a => a.getName().toLowerCase().indexOf('shipping register') !== -1);
  if (!tieneBOL || !tieneShipping) {
    const faltante = !tieneBOL ? 'el Bill of Lading' : 'el Shipping Register';
    throw new Error('Falta ' + faltante + ' en el hilo de correo; revisa manualmente.');
  }

  const destino = extraerDestino_(mensaje.getPlainBody());
  const entrega = entregaPorDestino_(mensaje.getPlainBody(), cliente); // "today", "tomorrow" o ""
  const prefijo = prefijoOrden_(mensaje.getSubject());
  return {
    correos: correos,
    asunto: prefijo + ' ' + orden,
    cuerpo: armarCuerpo_(prefijo + ' ' + orden, destino, entrega),
    adjuntos: adjuntos,
    cliente: cliente
  };
}

function armarCuerpo_(ordenTxt, destino, entrega) {
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  const hora = Number(Utilities.formatDate(new Date(), tz, 'H'));
  const saludo = hora < 12 ? 'Good morning,' : 'Good afternoon,';

  let linea;
  if (destino && entrega) {
    linea = 'Order ' + ordenTxt + ' for delivery ' + entrega + ' at ' + destino + '.';
  } else if (destino) {
    linea = 'Order ' + ordenTxt + ' is on its way to ' + destino + '.';
  } else {
    linea = 'Order ' + ordenTxt + ' is on its way.';
  }

  return saludo + '\n\n' + linea + '\n\n' +
    'Please find attached the Bill of Lading and Shipping Register.\n\n' + CONFIG.FIRMA;
}

// ===================== FUNCIONES DE APOYO =====================
function cargarDirectorio_(ss) {
  const hoja = ss.getSheetByName(CONFIG.HOJA_DIRECTORIO);
  if (!hoja) return [];
  const datos = hoja.getDataRange().getValues();
  const lista = [];
  for (let i = 1; i < datos.length; i++) {
    const nombre = String(datos[i][0] || '').trim();
    const correos = String(datos[i][1] || '').trim();
    const entrega = String(datos[i][2] || '').trim().toLowerCase();
    const alias = String(datos[i][3] || '').split(',').map(a => normalizar_(a)).filter(a => a);
    if (nombre && correos) {
      lista.push({ nombre: nombre, clave: normalizar_(nombre), alias: alias, correos: correos, entrega: entrega });
    }
  }
  return lista;
}

/**
 * Día de entrega según la ciudad del DESTINO del correo (pestaña "Entregas"):
 *   columna A = ciudad, B = today / tomorrow,
 *   C (opcional) = hora límite: si B es "today" pero se despacha a esa hora o después, pasa a "tomorrow"
 *   (ej. Fresno: today, 11 -> hoy si se envía antes de las 11:00, mañana si es después).
 * Si la ciudad no está en "Entregas", usa la columna C del Directorio para ese cliente.
 */
function entregaPorDestino_(cuerpo, cliente) {
  const destino = ' ' + normalizar_(bloqueDestino_(cuerpo)) + ' ';
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const hoja = ss.getSheetByName(CONFIG.HOJA_ENTREGAS);
  if (hoja) {
    const datos = hoja.getDataRange().getValues();
    for (let i = 1; i < datos.length; i++) {
      const ciudad = normalizar_(datos[i][0]);
      let entrega = String(datos[i][1] || '').trim().toLowerCase();
      const limite = parseFloat(datos[i][2]);
      if (ciudad && entrega && destino.indexOf(' ' + ciudad + ' ') !== -1) {
        if (entrega === 'today' && !isNaN(limite)) {
          const hora = Number(Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'H')) +
                       Number(Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'm')) / 60;
          if (hora >= limite) entrega = 'tomorrow';
        }
        return entrega;
      }
    }
  }
  return entregaCliente_(cliente);
}

function entregaCliente_(cliente) {
  const item = cargarDirectorio_(SpreadsheetApp.getActiveSpreadsheet())
    .filter(d => d.nombre === cliente)[0];
  return item ? item.entrega : '';
}

function mapaOrdenes_(hoja) {
  const datos = hoja.getDataRange().getValues();
  const mapa = {};
  for (let r = 1; r < datos.length; r++) {
    const o = String(datos[r][COL.ORDEN - 1]).trim();
    if (o) mapa[o] = r + 1;
  }
  return mapa;
}

/** Último mensaje del hilo (que no sea tuyo) que trae el PDF del Bill of Lading. */
function ultimoMensajeConBOL_(hilo, miCorreo) {
  const mensajes = hilo.getMessages();
  for (let i = mensajes.length - 1; i >= 0; i--) {
    const m = mensajes[i];
    if (m.getFrom().toLowerCase().indexOf(miCorreo) !== -1) continue;
    const tieneBOL = m.getAttachments().some(a => {
      const n = a.getName().toLowerCase();
      return n.endsWith('.pdf') && n.indexOf('bill of lading') !== -1;
    });
    if (tieneBOL) return m;
  }
  return null;
}

/** El Bill of Lading y el Shipping Register mas recientes de TODO el hilo
 * (no solo del ultimo mensaje): si una correccion reenvia solo uno de los
 * dos documentos, el otro se sigue tomando de un mensaje anterior del hilo. */
function adjuntosBOL_(mensaje) {
  const miCorreo = Session.getEffectiveUser().getEmail().toLowerCase();
  const mensajes = mensaje.getThread().getMessages();
  let bol = null, shipping = null;
  for (let i = mensajes.length - 1; i >= 0; i--) {
    const m = mensajes[i];
    if (m.getFrom().toLowerCase().indexOf(miCorreo) !== -1) continue;
    m.getAttachments().forEach(a => {
      const n = a.getName().toLowerCase();
      if (!n.endsWith('.pdf')) return;
      if (!bol && n.indexOf('bill of lading') !== -1) bol = a;
      if (!shipping && n.indexOf('shipping register') !== -1) shipping = a;
    });
    if (bol && shipping) break;
  }
  return [bol, shipping].filter(Boolean);
}

/**
 * Puntúa cada cliente del Directorio (se suman):
 *   nombre del cliente en el BOL = 10, cada palabra clave en el BOL = 2,
 *   nombre o palabra clave en el DESTINO del correo = 1.
 * Gana el puntaje más alto; si hay empate arriba, la fila queda en "Revisar cliente".
 * Nota: en los BOLs de Harvest Tek el Consignee siempre es HARVEST TEK, INC.; el cliente está
 * en Destination y en la descripción del producto.
 */
function detectarCliente_(bolBlob, cuerpo, directorio) {
  let texto = '';
  if (bolBlob) {
    try { texto = extraerTextoPDF_(bolBlob); } catch (e) { Logger.log('No se pudo leer el PDF: ' + e.message); }
  }
  const bol = ' ' + normalizar_(texto) + ' ';
  const destino = ' ' + normalizar_(bloqueDestino_(cuerpo)) + ' ';
  const contiene = (fuente, clave) => clave && fuente.indexOf(' ' + clave + ' ') !== -1;

  let mejor = 0;
  let candidatos = [];
  directorio.forEach(item => {
    let p = 0;
    if (contiene(bol, item.clave)) p += 10;
    item.alias.forEach(a => { if (contiene(bol, a)) p += 2; });
    if (contiene(destino, item.clave) || item.alias.some(a => contiene(destino, a))) p += 1;
    if (p === 0) return;
    if (p > mejor) { mejor = p; candidatos = [item]; }
    else if (p === mejor) candidatos.push(item);
  });
  return { candidatos: candidatos, textoBOL: texto };
}

/** Convierte el PDF a Google Doc de forma temporal para leer su texto y luego lo borra. */
function extraerTextoPDF_(blob) {
  const meta = { name: 'tmp_BOL_' + Date.now(), mimeType: 'application/vnd.google-apps.document' };
  const limite = 'limiteBOL' + Date.now();
  const inicio = Utilities.newBlob('--' + limite + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(meta) + '\r\n--' + limite + '\r\nContent-Type: application/pdf\r\n\r\n').getBytes();
  const fin = Utilities.newBlob('\r\n--' + limite + '--').getBytes();
  const payload = inicio.concat(blob.getBytes()).concat(fin);

  const resp = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
    method: 'post',
    contentType: 'multipart/related; boundary=' + limite,
    payload: payload,
    headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() },
    muteHttpExceptions: true
  });
  if (resp.getResponseCode() >= 300) throw new Error('Drive ' + resp.getResponseCode() + ': ' + resp.getContentText());
  const id = JSON.parse(resp.getContentText()).id;
  try {
    return DocumentApp.openById(id).getBody().getText();
  } finally {
    DriveApp.getFileById(id).setTrashed(true);
  }
}

/** Texto crudo del bloque DESTINO del correo (hasta la línea de SEAL). */
function bloqueDestino_(cuerpo) {
  const limpio = String(cuerpo || '').replace(/\*/g, '').replace(/\r/g, '');
  const m = limpio.match(/DESTINO:\s*([\s\S]{0,300})/i);
  if (!m) return '';
  return m[1].split(/SEAL|TEMP RECORDER|NO DE PALLETS/i)[0];
}

/** Destino legible: "Legacy Cooling (Yuma, AZ)" o "Fresh Express (Yuma, AZ)". */
function extraerDestino_(cuerpo) {
  const lineas = bloqueDestino_(cuerpo).split('\n')
    .map(l => l.replace(/^>\s*/, '').trim())
    .filter(l => l && !/^<http/i.test(l));
  if (lineas.length === 0) return '';
  const nombre = lineas[0];
  for (const l of lineas.slice(1, 5)) {
    const c = l.match(/^(.+?),?\s+([A-Z]{2})\s+\d{4,5}\b/);
    if (c) {
      const ciudad = c[1].replace(/,$/, '').toLowerCase().replace(/\b\w/g, x => x.toUpperCase());
      return nombre + ' (' + ciudad + ', ' + c[2] + ')';
    }
  }
  return nombre;
}

/** Número de orden del asunto: "SO# 104571 PARA CRUCE..." -> "104571". */
function numeroOrden_(asunto) {
  const m = String(asunto).match(/\b(?:SO|QT)?\s*#?\s*(\d{5,7})\b/i);
  return m ? m[1] : null;
}

/** "SO" o "QT" según el asunto original (por defecto "SO"). */
function prefijoOrden_(asunto) {
  const m = String(asunto).match(/\b(SO|QT)\s*#?\s*\d{5,7}/i);
  return m ? m[1].toUpperCase() : 'SO';
}

function yaEnviadaManual_(orden) {
  return GmailApp.search('in:sent subject:"SO ' + orden + '" -subject:CRUCE', 0, 1).length > 0;
}

function normalizar_(s) {
  return String(s || '').toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]+/g, ' ').trim();
}

// Mensajes ya revisados que no aplican (cliente fuera del Directorio o enviados a mano)
function cargarOmitidos_(directorio) {
  const props = PropertiesService.getScriptProperties();
  // Si cambias el Directorio (nuevo cliente o palabra clave), se vuelven a revisar los correos
  const firma = JSON.stringify(directorio.map(d => [d.clave, d.alias]));
  if (props.getProperty('FIRMA_DIRECTORIO') !== firma) {
    props.setProperty('FIRMA_DIRECTORIO', firma);
    props.deleteProperty('OMITIDOS');
  }
  const raw = props.getProperty('OMITIDOS');
  const obj = raw ? JSON.parse(raw) : {};
  const limite = Date.now() - 7 * 24 * 3600 * 1000;
  Object.keys(obj).forEach(k => { if (obj[k] < limite) delete obj[k]; });
  return obj;
}

function guardarOmitidos_(obj) {
  PropertiesService.getScriptProperties().setProperty('OMITIDOS', JSON.stringify(obj));
}

// ===================== 4. ENVÍO AL DESPACHAR DESDE LA APP =====================
// Pestaña "Despachos app" (bitácora). Columnas:
const DCOL = {
  SO: 1, CAMION: 2, DESPACHO: 3, POR: 4, ENVIAR_DESDE: 5, ESTADO: 6, NOTA: 7, ACTUALIZADO: 8, ENVIO: 9
};
const D_ENCABEZADOS = ['Orden (SO#)', 'Camión (app)', 'Despacho', 'Despachó', 'Enviar a partir de',
                       'Estado', 'Nota', 'Actualizado', 'Fecha de envío'];
// Estados que se siguen revisando en cada vuelta
const D_ACTIVOS = ['Programado', 'Esperando BOL', 'Revisar', 'Error'];

/** La app llama aquí (POST) con { idToken, accion, camionId, sos: [...] }. */
function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const email = verificarToken_(body.idToken);
    const sos = (body.sos || []).map(s => String(s).trim()).filter(s => /^\d{5,7}$/.test(s));
    if (body.accion === 'despacho') {
      if (!sos.length) throw new Error('Sin SO');
      registrarDespacho_(sos, String(body.camionId || ''), email);
    } else if (body.accion === 'cancelar') {
      cancelarDespacho_(sos, email);
    } else if (body.accion !== 'estado') {
      throw new Error('Acción desconocida');
    }
    return json_({ ok: true, modo: modoEnvio_(), usuario: email, estados: estadosDespacho_(sos) });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

function doGet() {
  return json_({ ok: true, servicio: 'control-embarques-bols', modo: modoEnvio_(), hora: new Date().toISOString() });
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/** Verifica el login de la app (token de Firebase), igual que los puentes de ventas y facturas. */
function verificarToken_(idToken) {
  if (!idToken) throw new Error('Sin sesión');
  const cache = CacheService.getScriptCache();
  const ck = 'tk_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, idToken)).slice(0, 40);
  const hit = cache.get(ck);
  if (hit) return hit;
  const r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + CONFIG.FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ idToken: idToken }),
    headers: { Referer: CONFIG.APP_URL }, muteHttpExceptions: true
  });
  if (r.getResponseCode() !== 200) throw new Error('Sesión inválida o vencida');
  const u = (JSON.parse(r.getContentText()).users || [])[0];
  const email = (u && u.email || '').toLowerCase();
  if (!u || !u.emailVerified || CONFIG.DOMINIOS.indexOf(email.split('@')[1]) < 0) throw new Error('Cuenta no autorizada');
  cache.put(ck, email, 600);
  return email;
}

function libro_() {
  return SpreadsheetApp.getActiveSpreadsheet() || SpreadsheetApp.openById('1BUodzruzyUwzDUgnpFqXq8q4aEIFDD_5ZmM98RQJUVM');
}

function hojaDespachos_() {
  const ss = libro_();
  let h = ss.getSheetByName(CONFIG.HOJA_DESPACHOS);
  if (!h) {
    h = ss.insertSheet(CONFIG.HOJA_DESPACHOS);
    h.getRange(1, 1, 1, D_ENCABEZADOS.length).setValues([D_ENCABEZADOS]).setFontWeight('bold');
    h.setFrozenRows(1);
    h.getRange('A:A').setNumberFormat('@');
  }
  return h;
}

/** Última fila de "Despachos app" para cada SO: { so: númeroDeFila }. */
function mapaDespachos_(h) {
  const datos = h.getDataRange().getValues();
  const mapa = {};
  for (let r = 1; r < datos.length; r++) {
    const so = String(datos[r][DCOL.SO - 1]).trim();
    if (so) mapa[so] = r + 1;
  }
  return mapa;
}

function registrarDespacho_(sos, camionId, email) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const h = hojaDespachos_();
    const mapa = mapaDespachos_(h);
    const ahora = new Date();
    const desde = new Date(ahora.getTime() + CONFIG.GRACIA_MIN * 60000);
    sos.forEach(so => {
      const f = mapa[so];
      if (f) {
        const estado = String(h.getRange(f, DCOL.ESTADO).getValue());
        // Ya registrado y vivo, o ya enviado de verdad: no se duplica.
        // Cancelado, Sombra, Prueba enviada, Sin BOL, Sin enviar: un despacho nuevo del mismo SO sí se registra.
        if (D_ACTIVOS.indexOf(estado) >= 0 || estado === 'Enviado') return;
      }
      h.appendRow([so, camionId, ahora, email, desde, 'Programado', '', ahora, '']);
      const n = h.getLastRow();
      h.getRange(n, DCOL.SO).setNumberFormat('@').setValue(so);
    });
  } finally {
    lock.releaseLock();
  }
}

function cancelarDespacho_(sos, email) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const h = hojaDespachos_();
    const mapa = mapaDespachos_(h);
    sos.forEach(so => {
      const f = mapa[so];
      if (!f) return;
      const estado = String(h.getRange(f, DCOL.ESTADO).getValue());
      if (estado === 'Programado' || estado === 'Esperando BOL') {
        h.getRange(f, DCOL.ESTADO, 1, 3).setValues([['Cancelado', 'Cancelado por ' + email, new Date()]]);
      }
    });
  } finally {
    lock.releaseLock();
  }
}

/** Estado para la app: { so: { estado, nota, enviarDesde, enviado } }. */
function estadosDespacho_(sos) {
  const res = {};
  if (!sos.length) return res;
  const h = hojaDespachos_();
  const datos = h.getDataRange().getValues();
  const ultima = {};
  for (let r = 1; r < datos.length; r++) ultima[String(datos[r][DCOL.SO - 1]).trim()] = datos[r];
  const emb = libro_().getSheetByName(CONFIG.HOJA_EMBARQUES);
  const filasEmb = emb ? mapaOrdenes_(emb) : {};
  const iso = v => (v instanceof Date) ? v.toISOString() : '';
  sos.forEach(so => {
    const d = ultima[so];
    if (d) {
      res[so] = { estado: String(d[DCOL.ESTADO - 1]), nota: String(d[DCOL.NOTA - 1] || ''),
                  enviarDesde: iso(d[DCOL.ENVIAR_DESDE - 1]), enviado: iso(d[DCOL.ENVIO - 1]) };
      return;
    }
    // Sin despacho registrado desde la app: ¿se envió a mano?
    const f = filasEmb[so];
    if (f) {
      const v = emb.getRange(f, COL.ESTATUS, 1, 2).getValues()[0];
      if (String(v[0]).indexOf('Enviado') === 0) res[so] = { estado: 'Enviado', nota: 'Enviado desde la hoja', enviarDesde: '', enviado: iso(v[1]) };
    }
  });
  return res;
}

/**
 * Corre al final de cada búsqueda de BOLs (cada 5 min). Para cada despacho vivo con la gracia vencida:
 * busca la orden en "Embarques" y la envía según el modo, o anota por qué no.
 */
function procesarDespachosApp_() {
  const ss = libro_();
  const h = ss.getSheetByName(CONFIG.HOJA_DESPACHOS);
  if (!h || h.getLastRow() < 2) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) return;
  try {
    const emb = ss.getSheetByName(CONFIG.HOJA_EMBARQUES);
    const filasEmb = mapaOrdenes_(emb);
    const modo = modoEnvio_();
    const ahora = new Date();
    const tz = ss.getSpreadsheetTimeZone();
    const datos = h.getDataRange().getValues();

    for (let r = 1; r < datos.length; r++) {
      const fila = r + 1;
      const so = String(datos[r][DCOL.SO - 1]).trim();
      const estado = String(datos[r][DCOL.ESTADO - 1]);
      const despacho = datos[r][DCOL.DESPACHO - 1];
      const desde = datos[r][DCOL.ENVIAR_DESDE - 1];
      if (!so || D_ACTIVOS.indexOf(estado) < 0) continue;
      if (desde instanceof Date && ahora < desde) continue; // sigue en la gracia
      const horas = (despacho instanceof Date) ? (ahora - despacho) / 3600000 : 0;

      const poner = (est, nota, envio) => {
        h.getRange(fila, DCOL.ESTADO, 1, 3).setValues([[est, nota || '', new Date()]]);
        if (envio) h.getRange(fila, DCOL.ENVIO).setValue(envio);
      };

      const fEmb = filasEmb[so];
      if (!fEmb) {
        if (horas > CONFIG.ESPERA_BOL_H) poner('Sin BOL', 'No llegó el BOL en ' + CONFIG.ESPERA_BOL_H + ' h');
        else if (estado !== 'Esperando BOL') poner('Esperando BOL', 'Se envía en cuanto llegue el BOL');
        continue;
      }

      const v = emb.getRange(fEmb, 1, 1, COL.ID_MENSAJE).getValues()[0];
      const est = String(v[COL.ESTATUS - 1]);

      if (est.indexOf('Enviado') === 0) {
        poner('Enviado', estado === 'Programado' || estado === 'Esperando BOL' ? 'Ya se había enviado desde la hoja' : 'Enviado desde la hoja',
              v[COL.FECHA_ENVIO - 1] || new Date());
        continue;
      }
      if (est === 'Revisar cliente' || est.indexOf('Actualizado') === 0 || est.indexOf('Error') === 0) {
        if (horas > CONFIG.SEGUIMIENTO_H) { poner('Sin enviar', 'Pasaron ' + CONFIG.SEGUIMIENTO_H + ' h sin enviarse'); continue; }
        const nota = est === 'Revisar cliente' ? 'Elegir el cliente en la hoja y marcar la casilla'
                   : est.indexOf('Actualizado') === 0 ? 'BOL actualizado: revisar y marcar la casilla'
                   : est;
        const nuevo = est.indexOf('Error') === 0 ? 'Error' : 'Revisar';
        if (estado !== nuevo || String(datos[r][DCOL.NOTA - 1]) !== nota) poner(nuevo, nota);
        continue;
      }
      if (est !== 'Pendiente') continue; // "Enviando..." u otro estado pasajero: siguiente vuelta

      // Listo para enviar
      if (modo === 'sombra') {
        poner('Sombra', 'Se habría enviado a las ' + Utilities.formatDate(ahora, tz, 'HH:mm') + ' a ' + v[COL.CLIENTE - 1]);
      } else if (modo === 'prueba') {
        try {
          const c = prepararCorreo_(v);
          const yo = Session.getEffectiveUser().getEmail();
          GmailApp.sendEmail(yo, '[PRUEBA] ' + c.asunto,
            'PRUEBA del envío automático. En modo real iría a:\n' + c.correos + '\n\n----------\n\n' + c.cuerpo,
            { attachments: c.adjuntos, name: CONFIG.NOMBRE_REMITENTE });
          poner('Prueba enviada', 'Solo a ' + yo + ' (cliente: ' + c.cliente + ')', new Date());
        } catch (err) {
          poner('Error', 'Prueba: ' + err.message);
        }
      } else {
        emb.getRange(fEmb, COL.APROBAR).setValue(true);
        enviarFilaInterno_(emb, fEmb);
        const fin = emb.getRange(fEmb, COL.ESTATUS, 1, 2).getValues()[0];
        if (String(fin[0]).indexOf('Enviado') === 0) poner('Enviado', 'Automático al despachar', fin[1] || new Date());
        else poner('Error', String(fin[0]));
      }
    }
  } finally {
    lock.releaseLock();
  }
}

// ---- Modo de envío (se guarda en Propiedades del script) ----
function modoEnvio_() {
  const m = PropertiesService.getScriptProperties().getProperty('MODO_ENVIO_APP');
  return (m === 'prueba' || m === 'real') ? m : 'sombra';
}
function ponerModo_(m) {
  PropertiesService.getScriptProperties().setProperty('MODO_ENVIO_APP', m);
  verModoEnvio();
}
function modoPrueba() { ponerModo_('prueba'); }
function modoSombra() { ponerModo_('sombra'); }
function modoReal() {
  const ui = SpreadsheetApp.getUi();
  if (ui.alert('Modo REAL', 'Los despachos de la app enviarán el BOL al cliente. ¿Activar?', ui.ButtonSet.YES_NO) === ui.Button.YES) ponerModo_('real');
}
function verModoEnvio() {
  const txt = { prueba: 'PRUEBA: solo te llega a ti', sombra: 'SOMBRA: no envía, solo anota', real: 'REAL: envía al cliente' }[modoEnvio_()];
  SpreadsheetApp.getActiveSpreadsheet().toast(txt, 'Envío al despachar', 8);
}
function procesarDespachosAhora() {
  procesarDespachosApp_();
  SpreadsheetApp.getActiveSpreadsheet().toast('Listo: revisa la pestaña "' + CONFIG.HOJA_DESPACHOS + '".', 'BOLs', 6);
}

/**
 * PRUEBA SIN LA APP: simula que se despachó una orden. Cambia el número y ejecuta
 * desde el editor. Borra antes cualquier renglón de ese SO en "Despachos app" (para poder
 * repetir la prueba) y se brinca la gracia para ver el resultado enseguida.
 */
function simularDespacho() {
  const SO = '104769'; // <-- cambia por un SO que esté en "Pendiente" en "Embarques"
  const h = hojaDespachos_();
  const datos = h.getDataRange().getValues();
  for (let r = datos.length - 1; r >= 1; r--) {
    if (String(datos[r][DCOL.SO - 1]).trim() === SO) h.deleteRow(r + 1);
  }
  registrarDespacho_([SO], 'prueba-editor', Session.getEffectiveUser().getEmail());
  h.getRange(mapaDespachos_(h)[SO], DCOL.ENVIAR_DESDE).setValue(new Date());
  procesarDespachosApp_();
  const res = estadosDespacho_([SO])[SO] || {};
  Logger.log('Modo: ' + modoEnvio_().toUpperCase() + ' | SO ' + SO + ' -> ' + res.estado + ' | ' + res.nota);
}

// ===================== DIAGNÓSTICO =====================
/**
 * Lee los BOLs de los correos de cruce de los últimos 7 días SIN tocar "Embarques" ni enviar nada.
 * Escribe en la pestaña "Prueba BOL" qué cliente detectaría y el texto que leyó del BOL,
 * para ajustar nombres y palabras clave del Directorio.
 */
function probarLecturaBOL() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const directorio = cargarDirectorio_(ss);
  const miCorreo = Session.getEffectiveUser().getEmail().toLowerCase();
  let hoja = ss.getSheetByName('Prueba BOL');
  if (!hoja) hoja = ss.insertSheet('Prueba BOL');
  hoja.clear();
  const filas = [['Orden', 'Asunto', 'Destino (correo)', 'Cliente(s) detectado(s)', 'Texto leído del BOL (inicio)']];
  GmailApp.search('subject:cruce has:attachment filename:pdf newer_than:7d', 0, 20).forEach(hilo => {
    const m = ultimoMensajeConBOL_(hilo, miCorreo);
    if (!m) return;
    const bol = adjuntosBOL_(m).filter(a => a.getName().toLowerCase().indexOf('bill of lading') !== -1)[0];
    const res = detectarCliente_(bol, m.getPlainBody(), directorio);
    filas.push([numeroOrden_(m.getSubject()) || '', m.getSubject(), extraerDestino_(m.getPlainBody()),
                res.candidatos.map(c => c.nombre).join(' / ') || '(ninguno)',
                String(res.textoBOL).replace(/\s+/g, ' ').substring(0, 1500)]);
  });
  hoja.getRange(1, 1, filas.length, filas[0].length).setValues(filas);
  hoja.getRange(1, 1, 1, filas[0].length).setFontWeight('bold');
  hoja.setColumnWidth(5, 600);
  ss.setActiveSheet(hoja);
  ss.toast('Listo: revisa la pestaña "Prueba BOL".', 'BOLs', 6);
}
