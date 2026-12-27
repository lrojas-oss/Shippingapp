// Lectura de los documentos de cruce: factura (XML), Bill of Lading (PDF), manifiesto CBP 7533 (PDF) y correo del cooler.
// Los PDF se leen por la POSICIÓN de cada texto en la hoja (no por el orden en que vienen), así no se revuelven las columnas.
const { getDocumentProxy } = require('unpdf');

const RFC_EMISOR = 'HTM1407028H2'; // distingue nuestra factura del XML de carta porte del transportista

const limpio = s => String(s || '').replace(/\s+/g, ' ').trim();
const num = s => { const n = parseFloat(String(s || '').replace(/[,$\s]/g, '')); return isFinite(n) ? n : null; };
// Los 6 dígitos finales de un número: "SO3104865" (dedazo real) → 104865
const sosDe = s => [...new Set(String(s || '').match(/\d{6}(?!\d)/g) || [])];

// ── PDF → lista de textos {p, x, y, w, s} ──
async function textosPdf(bytes) {
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const out = [];
  for (let p = 1; p <= Math.min(pdf.numPages, 6); p++) {
    const c = await (await pdf.getPage(p)).getTextContent();
    c.items.forEach(i => { if (i.str && i.str.trim()) out.push({ p, x: i.transform[4], y: i.transform[5], w: i.width, s: limpio(i.str) }); });
  }
  return out;
}
// Une textos vecinos; si casi se tocan son la misma palabra partida por el PDF ("A" + "LBERTO")
function unir(L) { return L.reduce((o, t, i) => o + (i && t.x - (L[i - 1].x + L[i - 1].w) > 1 ? ' ' : '') + t.s, ''); }
// Renglones de arriba hacia abajo, cada uno de izquierda a derecha
function renglones(T) {
  const R = [];
  [...T].sort((a, b) => a.p - b.p || b.y - a.y || a.x - b.x).forEach(t => {
    const r = R[R.length - 1];
    if (r && r.p === t.p && Math.abs(r.y - t.y) < 3) r.t.push(t); else R.push({ p: t.p, y: t.y, t: [t] });
  });
  R.forEach(r => { r.t.sort((a, b) => a.x - b.x); r.s = unir(r.t); });
  return R;
}
// Texto a la derecha de una etiqueta, en el mismo renglón y hasta "ancho" puntos
function valorDe(T, etiqueta, ancho) {
  const e = T.find(t => t.s.toLowerCase() === etiqueta.toLowerCase());
  if (!e) return '';
  return unir(T.filter(t => t !== e && t.p === e.p && Math.abs(t.y - e.y) < 3 && t.x > e.x && t.x < e.x + ancho).sort((a, b) => a.x - b.x));
}

// ── Bill of Lading ──
function leerBol(T) {
  const so = sosDe(valorDe(T, 'Order #:', 130))[0] || '';
  // "F56/YP79846 CA", "B-60/TP4963 ID"; a veces falta la diagonal ("F59YP98123 CA")
  const unidad = s => {
    const m = limpio(s).toUpperCase().match(/^(.*?)(?:\s+([A-Z]{2}))?$/) || [];
    const cuerpo = m[1] || '', i = cuerpo.indexOf('/');
    return { texto: limpio(s), eco: i >= 0 ? cuerpo.slice(0, i).trim() : '', placa: i >= 0 ? cuerpo.slice(i + 1).trim() : '', estado: m[2] || '' };
  };
  const dest = T.find(t => t.p === 1 && t.s === 'Destination:');
  const destino = dest ? T.filter(t => t.p === 1 && Math.abs(t.x - dest.x) < 6 && t.y < dest.y - 5 && t.y > dest.y - 75).sort((a, b) => b.y - a.y).map(t => t.s) : [];
  // Renglones entre el encabezado "Shipped / Description" y "Inspection:"
  const lineas = [], notas = [];
  [...new Set(T.map(t => t.p))].forEach(p => {
    const P = T.filter(t => t.p === p), h = P.find(t => t.s === 'Shipped'), fin = P.find(t => /^Inspection:/.test(t.s));
    if (!h) return;
    renglones(P.filter(t => t.y < h.y - 4 && (!fin || t.y > fin.y + 4))).forEach(r => {
      const izq = r.t.filter(t => t.x < 172).map(t => t.s).join(''), med = unir(r.t.filter(t => t.x >= 172 && t.x < 525)), der = r.t.filter(t => t.x >= 525).map(t => t.s).join('');
      if (/[A-Za-z]/.test(med) && num(izq) !== null && num(der) !== null) lineas.push({ cant: num(izq), desc: med, lb: num(der) });
      else if (med) notas.push(limpio((num(izq) !== null ? izq + ' ' : '') + med));
    });
  });
  const N = notas.join('\n');
  lineas.forEach(l => { l.bins = /\bBINS?\b/i.test(l.desc) && Math.abs(l.cant - l.lb) < 1; }); // en bins la "cantidad" son libras
  return {
    so, lineas, sellos: sellosDe(N),
    bins: num((N.match(/(\d+)\s*BINS?\b/i) || [])[1]),
    tarimas: num((N.match(/PALLETS?\s*:?\s*(\d+)/i) || [])[1]),
    chofer: valorDe(T, 'Driver:', 105), truck: unidad(valorDe(T, 'Truck Lic:', 140)), caja: unidad(valorDe(T, 'Trailer Lic:', 140)), destino
  };
}
// "SEAL1: 021", "SEAL 2 :018"; a veces los dos dicen SEAL1
function sellosDe(s) { return [...String(s || '').matchAll(/SEAL\s*#?\s*\d?\s*:\s*([A-Z0-9-]{4,})/gi)].map(m => m[1].toUpperCase()); }

// ── Factura (CFDI con complemento de comercio exterior) ──
function leerFactura(x) {
  const attrs = t => { const o = {}; [...t.matchAll(/([\w:]+)="([^"]*)"/g)].forEach(m => { o[m[1]] = entidades(m[2]); }); return o; };
  const uno = tag => { const m = x.match(new RegExp('<(?:\\w+:)?' + tag + '\\s([^>]*)>')); return m ? attrs(m[1]) : null; };
  const todos = tag => [...x.matchAll(new RegExp('<(?:\\w+:)?' + tag + '\\s([^>]*)>', 'g'))].map(m => attrs(m[1]));
  const em = uno('Emisor'), ce = uno('ComercioExterior');
  if (!em || String(em.Rfc).toUpperCase() !== RFC_EMISOR || !ce) return null;
  const aduana = todos('Mercancia');
  return {
    folio: (uno('Comprobante') || {}).Folio || '', uuid: (uno('TimbreFiscalDigital') || {}).UUID || '',
    so: sosDe(ce.Observaciones), total: num(ce.TotalUSD),
    lineas: todos('Concepto').map((c, i) => {
      // La mercancía de aduana se empata por NoIdentificacion; si se repite, por posición
      const iguales = aduana.filter(a => a.NoIdentificacion === c.NoIdentificacion);
      const a = iguales.length === 1 ? iguales[0] : aduana[i] || {};
      return {
        id: c.NoIdentificacion || '', desc: limpio(c.Descripcion).replace(/\s*-\s*[^-]*$/, ''), kilos: /KGM/i.test(c.ClaveUnidad || '') || /KILO/i.test(c.Unidad || ''),
        cant: num(c.Cantidad), precio: num(c.ValorUnitario), importe: num(c.Importe),
        fraccion: a.FraccionArancelaria || '', kgAduana: num(a.CantidadAduana), precioAduana: num(a.ValorUnitarioAduana), usdAduana: num(a.ValorDolares)
      };
    })
  };
}
function entidades(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// ── Manifiesto (CBP 7533 de Polkinhorn). Se reconoce por su contenido: el nombre del archivo cambia ("MANIFEST.pdf", "harv 93.pdf") ──
function esManifiesto(T) { return T.some(t => /ACE E-MANIFEST|INWARD CARGO MANIFEST/i.test(t.s)); }
const ESTADOS_MX = /^(BCN|BCS|BC|SON|SIN|CHH|COA|TAM|NLE|JAL|MEX|DGO|MX)$/;
function placas(s) { // "CA YP79846 / BCN 54AV1A" → [{estado, placa, mx}]
  return String(s || '').split('/').map(limpio).filter(Boolean).map(x => {
    const m = x.toUpperCase().match(/^(?:([A-Z]{2,3})\s+)?(.+)$/);
    return { estado: m[1] || '', placa: m[2], mx: ESTADOS_MX.test(m[1] || '') };
  });
}
function leerManifiesto(T) {
  // Hojas del formulario 7533 (si la carga es larga, "DELIVER AT" pasa a la segunda); la última es la carátula ACE
  const hojas = T.filter(t => /INWARD CARGO MANIFEST/i.test(t.s)).map(t => t.p);
  const P = T.filter(t => t.p === (hojas[0] || 1)), R = renglones(P), RT = renglones(T.filter(t => hojas.includes(t.p)));
  const tras = re => { for (const r of R) { const m = r.s.match(re); if (m) return limpio(m[1]); } return ''; };
  const port = P.find(t => /^6\. Port of Arrival/i.test(t.s));
  const puerto = port ? (P.filter(t => t.y < port.y - 5 && t.y > port.y - 25 && t.x < 300)[0] || {}).s || '' : '';
  const ace = P.find(t => /ACE E-MANIFEST/i.test(t.s));
  const eco = ace ? (P.filter(t => t.x > 105 && t.x < 180 && t.y > ace.y - 4 && t.y < ace.y + 20)[0] || {}).s || '' : '';
  // Bloque de carga: de "INV#" hasta "DELIVER AT" o el pie. Los SO van en la 1a columna (varios si es consolidado).
  const iIni = R.findIndex(r => /INV#/.test(r.s));
  let iFin = R.findIndex((r, i) => i > iIni && /DELIVER AT|CARRIER'S CERTIFICATE/i.test(r.s)); if (iFin < 0) iFin = R.length;
  const partidas = []; let so = [];
  if (iIni >= 0) R.slice(iIni, iFin).forEach(r => {
    const izq = unir(r.t.filter(t => t.x < 115)), der = unir(r.t.filter(t => t.x >= 115));
    so = so.concat(sosDe(izq.replace(/INV#/g, '')));
    const v = der.match(/INVOICE VALUE:\s*([\d,.]+)/i);
    if (v) { partidas.push({ valor: num(v[1]), desc: '' }); return; }
    const u = partidas[partidas.length - 1]; if (!u) return;
    const q = der.match(/^([\d,]+)\s*([A-Z]{2,4})\s+([\d,.]+)\s*([KLP])[A-Z]*$/i);
    if (q) { u.cant = num(q[1]); u.unidad = q[2].toUpperCase(); u.peso = num(q[3]); u.enKilos = q[4].toUpperCase() === 'K'; }
    else if (der && !/^(FDA|USDA|PNC|Finalized|<<<|SCN)/i.test(der) && u.cant != null) u.desc = limpio(u.desc + (u.desc ? ' / ' : '') + der);
  });
  const iDel = RT.findIndex(r => /DELIVER AT/i.test(r.s));
  const entrega = iDel >= 0 ? RT.slice(iDel + 1).filter(r => !/CARRIER|BROKER|undersigned|Port Director/i.test(r.s)).slice(0, 6).map(r => unir(r.t.filter(t => t.x >= 170 && t.x < 390))).filter(Boolean) : [];
  const fin = entrega.findIndex(l => /\b[A-Z]{2}\s+\d{4,5}\b/.test(l));
  const hoja2 = renglones(T.filter(t => !hojas.includes(t.p))).map(r => r.s).join('\n');
  return {
    so: [...new Set(so)], viaje: tras(/TRIP#:\s*(.+)$/i), entry: (hoja2.match(/\b\d{3}-\d{7}-\d\b/) || [])[0] || '',
    chofer: tras(/Driver in charge:\s*(.+)$/i), truck: placas(tras(/TRUCK LIC\. PLATE:\s*(.+)$/i)), cajaPlacas: placas(tras(/TRAILER LIC\. PLATE:\s*(.+)$/i)), cajaEco: eco,
    sellos: R.map(r => (r.s.match(/EQUIP\. SEAL:\s*(\S+)/i) || [])[1]).filter(Boolean).map(s => s.toUpperCase()),
    puerto, partidas, entrega: fin >= 0 ? entrega.slice(0, fin + 1) : entrega
  };
}

// ── Correo del cooler: solo el texto nuevo, sin lo citado de correos anteriores ──
function textoNuevo(c) {
  return String(c || '').replace(/\r/g, '').replace(/\*/g, '').split(/^\s*>|^\s*El (?:lun|mar|mi[eé]|jue|vie|s[aá]b|dom)\S*[ ,][^\n]*20\d\d|^\s*(?:From|De|Enviado el|Sent):\s/mi)[0];
}
function puertoDe(s) { const m = String(s || '').match(/CRUCE\s+POR\s+(SAN\s+LUIS|MEXICALI|TIJUANA|OTAY|CALEXICO)/i); return m ? m[1].toUpperCase().replace(/\s+/g, ' ') : ''; }

// Lee un correo completo. Regresa [{so, tipo:'bol'|'factura'|'manifiesto'|'correo'|'ilegible', t, id, d}]
// m = {id, t, de, asunto, cuerpo, adjuntos:[{nombre, bytes}]}
async function leerMensaje(m) {
  const out = [], de = String(m.de || '').toLowerCase();
  const pon = (so, tipo, d) => { if (so) out.push({ so, tipo, t: m.t, id: m.id, d }); };
  const delAsunto = sosDe(m.asunto);
  if (/@polkinhorn\.us$/.test(de)) {
    for (const a of (m.adjuntos || []).filter(a => /\.pdf$/i.test(a.nombre))) {
      try {
        const T = await textosPdf(a.bytes);
        if (!esManifiesto(T)) continue;
        const d = leerManifiesto(T);
        (d.so.length ? d.so : delAsunto).forEach(so => pon(so, 'manifiesto', d));
      } catch (e) { delAsunto.forEach(so => pon(so, 'ilegible', { que: 'manifiesto', archivo: a.nombre, error: String(e.message || e).slice(0, 120) })); }
    }
    return out;
  }
  for (const a of m.adjuntos || []) {
    const delNombre = sosDe(a.nombre.replace(/Ingreso.*$/i, ''))[0] || delAsunto[0];
    if (/\.xml$/i.test(a.nombre)) {
      const f = leerFactura(Buffer.from(a.bytes).toString('utf8'));
      if (f) pon(delNombre || f.so[0], 'factura', f);
    } else if (/bill\s*of\s*lading/i.test(a.nombre) && /\.pdf$/i.test(a.nombre)) {
      try { const b = leerBol(await textosPdf(a.bytes)); pon(b.so || delNombre, 'bol', b); }
      catch (e) { pon(delNombre, 'ilegible', { que: 'BOL', archivo: a.nombre, error: String(e.message || e).slice(0, 120) }); }
    }
  }
  const nuevo = textoNuevo(m.cuerpo), sellos = sellosDe(nuevo), esRespuesta = /^\s*(re|rv|fwd?)\s*:/i.test(m.asunto || '');
  const puerto = puertoDe(nuevo) || (esRespuesta ? '' : puertoDe(m.asunto));
  if (sellos.length || puerto) [...new Set(delAsunto.concat(out.map(o => o.so)))].forEach(so => pon(so, 'correo', { sellos, puerto }));
  return out;
}

module.exports = { leerMensaje, leerBol, leerFactura, leerManifiesto, textosPdf, sosDe, textoNuevo, sellosDe };
