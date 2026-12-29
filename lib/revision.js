// Reglas de la revisión de documentos de cruce (sin IA: comparaciones fijas).
//   Revisión 1: factura contra BOL.   Revisión 2: manifiesto contra BOL y factura.
// Nivel de cada hallazgo: 'e' = error (🔴)   'r' = revisar (🟡)
// Decisiones de Luis Miguel (27-dic-2026): bultos en CAJAS (ya no tarimas), "LETTUCE" a secas se acepta con marca,
// de las placas solo importan las americanas, y el código postal del destino NO se revisa.

const LB_KG = 0.45359237;
const TOL_PESO = 0.002;       // 0.2 %
const FRACCION_DEF = {        // respaldo si no llega la hoja "CLAVE SAT Y FRACC"; iceberg confirmada con el agente aduanal
  romaine: '0705199900', iceberg: '0705199900', cauliflower: '0704100399', broccoli: '0704100399',
  sudan: '1214909900', greenbean: '0708200100', snappea: '0708100100'
};
const NOMBRE = { romaine: 'romaine', iceberg: 'iceberg', cauliflower: 'coliflor', broccoli: 'brócoli', sudan: 'sudán', greenbean: 'ejote', snappea: 'chícharo', watermelon: 'sandía' };

const sinAc = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
const alnum = s => sinAc(s).replace(/[^A-Z0-9]/g, '');
const f0 = n => Math.round(n).toLocaleString('en-US');
const f2 = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cerca = (a, b, tol) => a != null && b != null && Math.abs(a - b) <= tol;

function producto(d) {
  const s = sinAc(d), r = [];
  if (/ICEBERG|LECHUGA BOLA|HEAD LETTUCE/.test(s)) r.push('iceberg');
  if (/ROMAINE|ROMANA|ROMAIN\b/.test(s)) r.push('romaine');
  if (/CAULIFLOWER|COLIFLOR/.test(s)) r.push('cauliflower');
  if (/BROCCOLI|BROCOLI/.test(s)) r.push('broccoli');
  if (/SUDAN|SORGO/.test(s)) r.push('sudan');
  if (/GREEN ?BEAN|EJOTE/.test(s)) r.push('greenbean');
  if (/SNAP ?PEA|CHICHARO/.test(s)) r.push('snappea');
  if (/WATERMELON|SANDIA/.test(s)) r.push('watermelon');
  return r;
}
const organico = d => /ORGANIC/.test(sinAc(d));
const presentacion = d => (sinAc(d).match(/\b(\d{1,2})\s*X\s*(\d{1,2})/) || []).slice(1, 3).join('x') || (sinAc(d).match(/\b(\d{1,2})\s*'?\s*S(?![A-Z]{3})/) || [])[1] || '';
// Palabras de la descripción sin "Lettuce" (la factura a veces la omite)
const palabras = d => sinAc(d).replace(/[^A-Z0-9 ]/g, '').split(/\s+/).filter(p => p && p !== 'LETTUCE');
function parecido(a, b) { const A = palabras(a), B = palabras(b); return A.filter(p => B.includes(p)).length / Math.max(A.length, B.length, 1); }
// Diferencias entre descripciones; la última palabra puede venir cortada ("Ocean Mist F")
function difPalabras(a, b) {
  const A = palabras(a), B = palabras(b), esta = (p, L) => L.some(q => q === p || (q.startsWith(p) && p.length >= 3) || (p.startsWith(q) && q.length >= 3));
  return [A.filter(p => p.length > 1 && !esta(p, B)), B.filter(p => p.length > 1 && !esta(p, A))];
}

// ── Listas de la hoja "Export -Worksheet 2026-27" (renglones crudos) ──
function tablaFracciones(filas) {
  const o = { ...FRACCION_DEF };
  (filas || []).forEach(r => { const p = producto(r[0])[0], f = String(r[3] || '').replace(/\D/g, ''); if (p && f.length >= 8) o[p] = f.padStart(10, '0'); });
  return o;
}
// Precios que no están en la hoja: variable PRECIOS_EXTRA de Vercel (el repo es público, no van en el código).
// JSON con renglones [cliente, producto, precio, unidad]. Si la hoja ya tiene ese cliente y producto, manda la hoja.
function conPreciosExtra(tablas, json) {
  if (!json || !tablas || !tablas.precios) return tablas;
  let extra;
  try { extra = JSON.parse(json); if (!Array.isArray(extra)) throw new Error('no es una lista'); }
  catch (e) { console.warn('PRECIOS_EXTRA: ' + e.message); return tablas; }
  const llave = (c, p) => sinAc(c).trim() + '|' + producto(p)[0] + '|' + organico(p);
  const hay = new Set(tablas.precios.map(r => llave(r[0], r[1])));
  const nuevos = extra.filter(r => !hay.has(llave(r[0], r[1]))).map(([c, p, precio, unidad]) => [c, p, '', '', '', String(precio), unidad]);
  return { ...tablas, precios: tablas.precios.concat(nuevos) };
}
const CLIENTES = [[/FEX|FRESH ?EXPRESS/, /FRESH EXPRESS/], [/OCEAN ?MIST|\bOMF?\b/, /MISTY|FFF/], [/\bFFF\b|FAMILY FRESH/, /FFF/], [/FRESH ?POINT|\bFSP\b/, /FRESHPOINT/], [/BALOIAN/, /BALOIAN/], [/BRAGA/, /BRAGA/], [/DOLE/, /DOLE/], [/TAYLOR/, /TAYLOR/], [/FRESH ?PREP/, /FRESH PREP/], [/FRESH ?WAY/, /FRESH WAY/], [/BORDER/, /BORDER/]];
// Precios posibles para una línea: {lb:[...], caja:[...]}
function preciosDe(filas, desc, bins) {
  const s = sinAc(desc), par = CLIENTES.find(c => c[0].test(s)), prod = producto(desc)[0], pres = presentacion(desc), org = organico(desc);
  if (!par || !prod) return null;
  let c = (filas || []).filter(r => par[1].test(sinAc(r[0])) && (producto(r[1])[0] || (/24/.test(r[1]) ? 'romaine' : '')) === prod && organico(r[1]) === org);
  if (!bins && pres) { const x = c.filter(r => presentacion(r[2]) === pres || (pres === '24' && /\bWH\b/.test(r[2] || ''))); if (x.length) c = x; }
  const $ = v => parseFloat(String(v || '').replace(/[$,]/g, '')), o = { lb: [], caja: [] };
  c.forEach(r => { const p = $(r[5]); if (!p) return; if (/LB/i.test(r[6] || '')) { o.lb.push(p); if ($(r[11])) o.caja.push($(r[11])); } else o.caja.push(p); });
  return bins ? (o.lb.length ? { lb: o.lb } : null) : (o.caja.length ? { caja: o.caja } : null);
}

// ══ Revisión 1: factura contra BOL ══
function revisarFactura(so, e, tablas) {
  const H = [], pon = (n, campo, txt) => H.push({ n, campo, txt });
  const F = e.factura && e.factura.d, B = e.bol && e.bol.d;
  if (!F) return null;
  if (!F.so.includes(so)) pon('e', 'Orden', `La factura dice ${F.so.join(', ') || 'sin orden'} y se envió como ${so}`);
  // Aritmética de la factura (no depende del BOL)
  F.lineas.forEach((l, i) => {
    const q = F.lineas.length > 1 ? ` (línea ${i + 1})` : '';
    const tol = (cant) => 0.011 + Math.abs(cant || 0) * 0.000051; // el precio trae 4 decimales
    if (!cerca(l.cant * l.precio, l.importe, tol(l.kilos ? l.cant : 0))) pon('e', 'Importe', `${l.cant} × ${l.precio} = ${f2(l.cant * l.precio)}, la factura dice ${f2(l.importe)}${q}`);
    if (l.kgAduana == null || l.usdAduana == null) pon('r', 'Aduana', `No se pudo leer la cantidad de aduana${q}`);
    else {
      if (!cerca(l.kgAduana * l.precioAduana, l.usdAduana, tol(l.kgAduana))) pon('e', 'Importe de aduana', `${l.kgAduana} kg × ${l.precioAduana} = ${f2(l.kgAduana * l.precioAduana)}, dice ${f2(l.usdAduana)}${q}`);
      if (!cerca(l.usdAduana, l.importe, 0.011)) pon('e', 'Importe de aduana', `Aduana ${f2(l.usdAduana)}, factura ${f2(l.importe)}${q}`);
    }
    const p = producto(l.desc)[0], fr = tablas.fracciones[p];
    if (!fr) pon('r', 'Fracción', `Sin fracción en la lista para "${l.desc}"; la factura trae ${l.fraccion}`);
    else if (l.fraccion !== fr) pon('e', 'Fracción', `${NOMBRE[p]}: dice ${l.fraccion || 'vacía'}, debe ser ${fr}`);
  });
  const suma = F.lineas.reduce((s, l) => s + (l.importe || 0), 0);
  if (!cerca(suma, F.total, 0.011)) pon('e', 'Total', `Las líneas suman ${f2(suma)}, el total dice ${f2(F.total)}`);

  if (!B) { pon('r', 'BOL', 'No ha llegado el BOL de esta orden: falta comparar'); return cierra(H); }
  if (!B.lineas.length) { pon('r', 'BOL', 'No se pudieron leer los productos del BOL: revisar a mano'); return cierra(H); }
  // Empatar cada línea del BOL con la más parecida de la factura
  const libres = F.lineas.slice();
  const pares = B.lineas.map(b => ({ b, f: null }));
  pares.map(p => libres.map(f => ({ p, f, s: parecido(p.b.desc, f.desc) + (p.b.bins === f.kilos ? 0.5 : 0) + (!p.b.bins && p.b.cant === f.cant ? 0.3 : 0) }))).flat()
    .sort((x, y) => y.s - x.s).forEach(x => { if (!x.p.f && libres.includes(x.f)) { x.p.f = x.f; libres.splice(libres.indexOf(x.f), 1); } });
  pares.forEach(({ b, f }) => {
    if (!f) { pon('e', 'Producto', `Falta en la factura: ${f0(b.cant)} ${b.desc}`); return; }
    const pb = producto(b.desc), pf = producto(f.desc);
    if (!pb.length) pon('r', 'Descripción', `Producto no reconocido en el BOL: "${b.desc}"`);
    if (pb.join() !== pf.join()) pon('e', 'Descripción', `BOL: ${b.desc} / factura: ${f.desc}`);
    else if (organico(b.desc) !== organico(f.desc)) pon('e', 'Descripción', `Orgánico no coincide. BOL: ${b.desc} / factura: ${f.desc}`);
    else if (presentacion(b.desc) !== presentacion(f.desc)) pon('e', 'Presentación', `BOL: ${b.desc} / factura: ${f.desc}`);
    else { const [x, y] = difPalabras(b.desc, f.desc); if (x.length || y.length) pon('r', 'Descripción', `BOL: ${b.desc} / factura: ${f.desc}`); }
    const kg = b.lb * LB_KG;
    if (f.kilos !== b.bins) pon('e', 'Unidad', `BOL en ${b.bins ? 'libras (bins)' : 'cajas'}, factura en ${f.kilos ? 'kilos' : 'cajas'}`);
    else if (!f.kilos && f.cant !== b.cant) pon('e', 'Cajas', `BOL ${f0(b.cant)}, factura ${f0(f.cant)} (${b.desc})`);
    if (f.kgAduana != null && !cerca(f.kgAduana, kg, Math.max(3, kg * TOL_PESO))) pon('e', 'Kilos', `BOL ${f0(b.lb)} lb = ${f0(kg)} kg, factura ${f0(f.kgAduana)} kg (${f0(f.kgAduana / LB_KG)} lb)`);
    if (!tablas.precios) return;
    const pr = preciosDe(tablas.precios, b.desc + ' ' + f.id, b.bins);
    if (!pr) pon('r', 'Precio', `Sin precio en la lista para "${b.desc}"`);
    else if (pr.lb) {
      const usd = f.importe / (f.kgAduana / LB_KG); // con los kilos de la factura: si están mal, ya se avisó arriba
      const porBol = f.importe / b.lb;
      if (![usd, porBol].some(v => pr.lb.some(p => Math.abs(v - p) <= p * 0.004))) pon('r', 'Precio', `$${usd.toFixed(4)}/lb, en la lista ${pr.lb.filter((v, i, a) => a.indexOf(v) === i).map(v => '$' + v).join(' o ')}/lb`);
    } else if (!pr.caja.some(p => Math.abs(p - f.precio) < 0.006)) pon('r', 'Precio', `$${f.precio}/caja, en la lista ${pr.caja.filter((v, i, a) => a.indexOf(v) === i).map(v => '$' + v).join(' o ')}`);
  });
  libres.forEach(f => pon('e', 'Producto', `Está en la factura y no en el BOL: ${f.desc}`));
  // Sellos del BOL contra el correo
  const sc = e.sellos && e.sellos.d;
  if (B.sellos.length < 2) pon('r', 'Sellos', `El BOL trae ${B.sellos.length ? 'solo ' + B.sellos.join(', ') : 'ningún sello legible'}`);
  if (!sc) pon('r', 'Sellos', 'No se encontraron sellos en el correo');
  else if (B.sellos.length && [...B.sellos].sort().join() !== [...sc].sort().join()) pon('e', 'Sellos', `BOL ${B.sellos.join(' y ')}, correo ${sc.join(' y ')}`);
  return cierra(H);
}

// ══ Revisión 2: manifiesto contra BOL y factura ══
const PUERTOS = [[/OTAY|2506/, 'TIJUANA'], [/CALEXICO|2507|2503/, 'MEXICALI'], [/SAN LUIS|2608/, 'SAN LUIS']];
// E = estados de todas las órdenes ({so: estado}); un manifiesto consolidado se compara contra la suma de sus órdenes
function revisarManifiesto(so, E) {
  const e = E[so], M = e.manifiesto && e.manifiesto.d;
  if (!M) return null;
  const H = [], pon = (n, campo, txt) => H.push({ n, campo, txt });
  if (!M.so.includes(so)) pon('e', 'Orden', `El manifiesto dice ${M.so.join(', ') || 'sin orden'}`);
  const sos = [...new Set([so, ...M.so])], varias = sos.length > 1;
  const Es = sos.map(x => E[x] || {}), sinF = sos.filter((x, i) => !Es[i].factura), sinB = sos.filter((x, i) => !Es[i].bol);
  const P = M.partidas, suma = k => P.reduce((s, p) => s + (p[k] || 0), 0);
  if (!P.length || P.some(p => p.cant == null || p.peso == null || p.valor == null)) pon('r', 'Carga', 'No se pudo leer completa la carga del manifiesto: revisar a mano');
  if (sinF.length) pon('r', 'Valor', `Falta la factura de ${sinF.join(' y ')} para comparar el valor`);
  else {
    const tot = Es.reduce((s, x) => s + x.factura.d.total, 0);
    if (P.length && !cerca(suma('valor'), tot, 0.51)) pon('e', 'Valor', `Manifiesto ${f2(suma('valor'))}, factura${varias ? 's' : ''} ${Es.map(x => x.factura.d.folio).join(' + ')} ${f2(tot)}`);
  }
  if (sinB.length) { pon('r', 'BOL', `Falta el BOL de ${sinB.join(' y ')} para comparar mercancía y transporte`); return cierra(H); }
  const Bs = Es.map(x => x.bol.d), L = Bs.flatMap(b => b.lineas);
  if (!L.length) { pon('r', 'BOL', 'No se pudieron leer los productos del BOL: revisar a mano'); return cierra(H); }

  // Bultos: cajas; en bins, bins
  const cajas = L.filter(l => !l.bins).reduce((s, l) => s + l.cant, 0);
  const binsDe = b => !b.lineas.some(l => l.bins) ? 0 : b.bins != null ? b.bins : b.lineas.every(l => l.bins) ? b.tarimas : null;
  const nb = Bs.map(binsDe), nBins = nb.includes(null) ? null : nb.reduce((s, x) => s + x, 0);
  const tarimas = Bs.reduce((s, b) => s + (b.tarimas || 0), 0), bultos = suma('cant');
  if (nBins == null) pon(bultos === tarimas ? 'e' : 'r', 'Bultos', `Manifiesto ${f0(bultos)}${bultos === tarimas ? ' (son las tarimas), deben ser' : '; el BOL lleva'} ${f0(cajas)} cajas más los bins (el BOL no dice cuántos bins)`);
  else if (P.length && bultos !== cajas + nBins) {
    const debe = [nBins ? f0(nBins) + ' bins' : '', cajas ? f0(cajas) + ' cajas' : ''].filter(Boolean).join(' + ');
    pon('e', 'Bultos', `Manifiesto ${f0(bultos)}${bultos === tarimas ? ' (son las tarimas)' : ''}, deben ser ${debe}`);
  }
  // Peso
  const lb = L.reduce((s, l) => s + l.lb, 0), kg = lb * LB_KG;
  const kgM = P.reduce((s, p) => s + (p.enKilos === false ? (p.peso || 0) * LB_KG : (p.peso || 0)), 0);
  if (P.length && !cerca(kgM, kg, Math.max(5, kg * TOL_PESO))) pon('e', 'Peso', `Manifiesto ${f0(kgM / LB_KG)} lb (${f0(kgM)} kg), BOL ${f0(lb)} lb (${f0(kg)} kg)`);
  // Descripción
  const d = P.map(p => p.desc).join(' / '), pm = producto(d), pb = [...new Set(L.flatMap(l => producto(l.desc)))];
  const deMas = pm.filter(x => !pb.includes(x)), deMenos = pb.filter(x => !pm.includes(x));
  const soloLechuga = d.split(' / ').some(x => !producto(x).length && /LETTUCE|LECHUGA/i.test(x)) && deMenos.every(x => x === 'romaine' || x === 'iceberg');
  if (!d) { if (P.length) pon('r', 'Descripción', 'No se pudo leer la descripción del manifiesto'); }
  else if (deMas.length || (deMenos.length && !soloLechuga)) pon('e', 'Descripción', `Manifiesto "${d}", el BOL lleva ${pb.map(x => NOMBRE[x]).join(' y ') || L.map(l => l.desc).join(', ')}`);
  else if (soloLechuga) pon('r', 'Descripción', `Dice solo "${d}"; el BOL lleva ${pb.map(x => NOMBRE[x]).join(' y ')}`);
  else if (d.split(' / ').map(presentacion).filter(Boolean).some(x => !L.some(l => presentacion(l.desc) === x))) pon('r', 'Descripción', `Manifiesto "${d}", BOL ${L.map(l => l.desc).join(' / ')}`);
  // Sellos: valen los más recientes (a veces cambian un sello solo por correo)
  const sel = [...new Set(Es.flatMap(x => x.sellos && (!x.bol.d.sellos.length || x.sellos.t >= x.bol.t) ? x.sellos.d : x.bol.d.sellos))];
  if (!sel.length) pon('r', 'Sellos', 'Sin sellos legibles en BOL ni correo para comparar');
  else if ([...sel].sort().join() !== [...new Set(M.sellos)].sort().join()) pon('e', 'Sellos', `Manifiesto ${M.sellos.join(' y ') || 'sin sellos'}, deben ser ${sel.join(' y ')}`);
  // Chofer: todas las palabras del BOL deben estar; las iniciales valen; un segundo nombre de más no avisa
  const nom = s => sinAc(s).replace(/[^A-Z ]/g, ' ').split(/\s+/).filter(Boolean), chofer = (Bs.find(b => b.chofer) || {}).chofer || '';
  const cb = nom(chofer), cm = nom(M.chofer);
  if (!cb.length || !cm.length) pon('r', 'Chofer', `No se pudo leer (BOL "${chofer}", manifiesto "${M.chofer}")`);
  else if (!cb.every(p => cm.some(q => p.length === 1 ? q[0] === p : q === p))) pon('e', 'Chofer', `Manifiesto ${M.chofer}, BOL ${chofer}. Confirmar cuál está bien`);
  // Placas americanas y económico de la caja
  const mejor = k => { const u = Bs.map(b => b[k]); return u.find(x => x.placa) || u.find(x => x.texto) || u[0]; };
  unidad('Placas del tracto', M.truck, mejor('truck'), null, pon);
  unidad('Placas de la caja', M.cajaPlacas, mejor('caja'), M.cajaEco, pon);
  // Destino (sin código postal). Si es consolidado, basta que coincida con una de las entregas
  const dif = Bs.map(b => destino(b.destino, M.entrega));
  if (dif.every(Boolean)) pon(dif[0].n, 'Destino', dif[0].txt);
  // Puerto
  const pto = Es.map(x => x.puerto).filter(Boolean).sort((a, b) => b.t - a.t)[0];
  const pc = pto && pto.d.replace('OTAY', 'TIJUANA').replace('CALEXICO', 'MEXICALI'), pmf = (PUERTOS.find(p => p[0].test(sinAc(M.puerto))) || [])[1];
  if (pc && pmf && pc !== pmf) pon('r', 'Puerto de cruce', `Manifiesto por ${pmf}, el correo dice ${pc}`);
  return cierra(H);
}
// lista = placas del manifiesto; u = unidad del BOL ("F56/YP79846 CA"); ecoM = económico del manifiesto (solo la caja)
function unidad(campo, lista, u, ecoM, pon) {
  const us = lista.filter(p => !p.mx), ver = us.map(p => (p.estado + ' ' + p.placa).trim()).join(', ');
  let eco = alnum(u.eco), placa = alnum(u.placa), igual = null;
  const cuerpo = alnum(u.texto.replace(/\s+[A-Z]{2}$/, ''));
  if (!cuerpo) { pon('r', campo, `No se pudo leer en el BOL; manifiesto ${ver || 'sin placa'}`); return; }
  if (!placa) { // sin diagonal: "F59YP98123" trae las dos cosas; "CN-103" solo el económico
    igual = us.find(p => cuerpo.endsWith(alnum(p.placa)));
    if (igual) { eco = cuerpo.slice(0, -alnum(igual.placa).length); placa = alnum(igual.placa); } else eco = cuerpo;
  } else igual = us.find(p => alnum(p.placa) === placa) ||
    us.find(p => u.texto.replace(/\s+[A-Z]{2}$/, '').length >= 13 && placa.length >= 5 && alnum(p.placa).startsWith(placa)); // Famous corta el campo a 13 letras
  if (!us.length) pon('e', campo, `El manifiesto no trae placa americana; BOL ${u.texto}`);
  else if (igual) { if (igual.estado && u.estado && igual.estado !== u.estado) pon('r', campo, `Misma placa, otro estado: manifiesto ${igual.estado}, BOL ${u.estado}`); }
  else if (!placa) pon('r', campo, `El BOL no trae la placa (${u.texto}); manifiesto ${ver}`);
  else pon('e', campo, `Manifiesto ${ver}, BOL ${u.texto}`);
  if (ecoM === null) return;
  if (!eco || !ecoM) pon('r', 'Económico de la caja', `No se pudo leer (BOL "${u.texto}", manifiesto "${ecoM}")`);
  else if (eco !== alnum(ecoM)) pon('e', 'Económico de la caja', `Manifiesto ${ecoM}, BOL ${u.eco || u.texto}`);
}
// Regresa null si coincide, o {n, txt}
function destino(b, m) {
  const parte = L => {
    const i = L.findIndex(l => /\b[A-Z]{2}\s*,?\s*\d{4,5}\b/i.test(l)), c = i >= 0 ? sinAc(L[i]).match(/^(.*?)[,\s]+([A-Z]{2})\s*,?\s*\d{4,5}/) : null;
    return { nombre: alnum(L[0]), calle: L.slice(1, i > 0 ? i : undefined).join(' '), ciudad: c ? alnum(c[1]) : '', estado: c ? c[2] : '' };
  };
  if (!b.length || !m.length) return { n: 'r', txt: 'No se pudo leer el destino en ' + (!b.length ? 'el BOL' : 'el manifiesto') };
  const B = parte(b), M = parte(m), txt = `Manifiesto ${m.join(', ')} / BOL ${b.filter(x => x !== 'USA').join(', ')}`;
  if (!B.ciudad || !M.ciudad) return { n: 'r', txt: 'No se pudo leer la ciudad. ' + txt };
  const nums = s => (sinAc(s).match(/\d+/g) || []), nb = nums(B.calle), nm = nums(M.calle);
  if (B.ciudad !== M.ciudad || B.estado !== M.estado || !(M.nombre.includes(B.nombre) || B.nombre.includes(M.nombre))) return { n: 'e', txt };
  return nb.length && nm.length && !nm.some(n => nb.includes(n)) ? { n: 'e', txt } : null;
}

const cierra = H => ({ nivel: H.some(h => h.n === 'e') ? 'error' : H.length ? 'revisar' : 'ok', hallazgos: H });

// ══ Estado por orden: de cada documento vale el más reciente ══
function acumular(estado, docs) {
  const e = estado ? JSON.parse(JSON.stringify(estado)) : {};
  const pon = (k, x, d) => { if (!e[k] || x.t >= e[k].t) e[k] = { t: x.t, id: x.id, d }; };
  [...docs].sort((a, b) => a.t - b.t).forEach(x => {
    if (x.tipo === 'correo') { if (x.d.sellos.length) pon('sellos', x, x.d.sellos); if (x.d.puerto) pon('puerto', x, x.d.puerto); }
    else if (x.tipo === 'ilegible') { e.ilegibles = e.ilegibles || {}; e.ilegibles[x.d.que] = { t: x.t, ...x.d }; }
    else { pon(x.tipo, x, x.d); if (e.ilegibles) delete e.ilegibles[x.tipo === 'bol' ? 'BOL' : x.tipo]; }
  });
  return e;
}
// estados = {so: estado} con la orden y las que vayan en el mismo manifiesto
function evaluar(so, estados, tablasCrudas) {
  const e = estados[so];
  const tablas = { fracciones: tablaFracciones((tablasCrudas || {}).fracciones), precios: (tablasCrudas || {}).precios || null }; // sin lista de precios no se revisa el precio;
  const factura = revisarFactura(so, e, tablas), manifiesto = revisarManifiesto(so, estados);
  const il = e.ilegibles || {}, ileg = q => ({ n: 'r', campo: 'Archivo', txt: `No se pudo abrir ${il[q].archivo}: revisar a mano` });
  let f = factura, m = manifiesto;
  if (il.BOL && f) f = cierra(f.hallazgos.concat(ileg('BOL')));
  if (il.manifiesto) m = cierra((m ? m.hallazgos : []).concat(ileg('manifiesto')));
  const F = e.factura && e.factura.d, M = e.manifiesto && e.manifiesto.d;
  if (f && F) Object.assign(f, { folio: F.folio, t: e.factura.t });
  if (m && M) Object.assign(m, { entry: M.entry, viaje: M.viaje, ordenes: M.so, t: e.manifiesto.t });
  const niv = [f, m].filter(Boolean).map(x => x.nivel);
  return { factura: f, manifiesto: m, nivel: niv.includes('error') ? 'error' : niv.includes('revisar') ? 'revisar' : niv.length ? 'ok' : 'pendiente' };
}

// ══ Avisos: solo cuando algo cambia respecto a la revisión anterior ══
const huella = r => r ? r.nivel + '|' + r.hallazgos.map(h => h.n + h.campo + h.txt).sort().join('|') : '';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function avisos(so, antes, ahora) {
  const out = [];
  [['factura', 'Factura'], ['manifiesto', 'Manifiesto']].forEach(([k, nombre]) => {
    const a = antes && antes[k], b = ahora[k];
    if (!b || huella(a) === huella(b)) return;
    // Manifiesto consolidado: un solo aviso, en la primera de sus órdenes
    const juntas = k === 'manifiesto' && b.ordenes && b.ordenes.length > 1 && b.ordenes.includes(so) ? b.ordenes : [so];
    if (juntas[0] !== so) return;
    const SO = juntas.join(' y ');
    if (b.nivel === 'ok') {
      if (a && a.nivel !== 'ok') out.push({ fase: k, nivel: 'ok', correo: a.nivel === 'error', titulo: `✅ ${nombre} corregid${k === 'factura' ? 'a' : 'o'} · SO ${SO}`, cuerpo: 'Ya coincide todo.', html: `<p>${nombre === 'Factura' ? 'La factura' : 'El manifiesto'} de la orden <b>${SO}</b> ya coincide en todo.</p>` });
      return;
    }
    const err = b.nivel === 'error', H = [...b.hallazgos].sort((x, y) => (x.n > y.n) - (x.n < y.n));
    const ref = k === 'factura' ? (b.folio ? 'folio ' + b.folio : '') : (b.entry ? 'entry ' + b.entry : '');
    out.push({
      fase: k, nivel: b.nivel, correo: err,
      titulo: `${err ? '⚠️ ' + nombre + ' con error' : '🟡 Revisar ' + nombre.toLowerCase()} · SO ${SO}`,
      cuerpo: H.slice(0, 4).map(h => `${h.campo}: ${h.txt}`).join('\n') + (H.length > 4 ? `\ny ${H.length - 4} más` : ''),
      html: `<p>${nombre} de la orden <b>${SO}</b>${ref ? ' (' + esc(ref) + ')' : ''}: ${err ? 'hay datos que no coinciden.' : 'hay datos por revisar.'}</p><table cellpadding="6" style="border-collapse:collapse">` +
        H.map(h => `<tr><td style="border:1px solid #ccc">${h.n === 'e' ? '🔴' : '🟡'} <b>${esc(h.campo)}</b></td><td style="border:1px solid #ccc">${esc(h.txt)}</td></tr>`).join('') + '</table>'
    });
  });
  return out;
}

module.exports = { acumular, evaluar, avisos, producto, presentacion, conPreciosExtra };
