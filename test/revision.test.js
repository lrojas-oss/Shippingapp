// Pruebas de las reglas con datos inventados (el repo es público: no poner aquí documentos reales).
// Correr: npm test
const test = require('node:test'), assert = require('node:assert');
const { acumular, evaluar, avisos } = require('../lib/revision');
const { textoNuevo, sellosDe, sosDe, leerFactura } = require('../lib/leer-documentos');

const LB = 0.45359237;
const u = (eco, placa, estado) => ({ texto: `${eco}/${placa} ${estado}`, eco, placa, estado });
const bol = x => ({ so: '900001', lineas: [{ cant: 1000, desc: 'Romaine Lettuce Hearts 12x3PE56c FEX Regular', lb: 28000, bins: false }], sellos: ['0001', '0002'], bins: null, tarimas: 20, chofer: 'JUAN PEREZ L', truck: u('F1', 'AA11111', 'CA'), caja: u('B-10', '1BB2222', 'CA'), destino: ['Fresh Express', 'Cattle Drive', 'YUMA AZ 6490', 'USA'], ...x });
const fac = x => ({ folio: '1', so: ['900001'], total: 7750, lineas: [{ id: 'X', desc: 'Romaine Lettuce Hearts 12x3PE56c FEX Regular', kilos: false, cant: 1000, precio: 7.75, importe: 7750, fraccion: '0705199900', kgAduana: +(28000 * LB).toFixed(3), precioAduana: 0.6102, usdAduana: 7750, ...x }] });
const man = x => ({ so: ['900001'], chofer: 'JUAN PÉREZ LÓPEZ', truck: [{ estado: 'CA', placa: 'AA11111' }, { estado: 'BCN', placa: '99ZZ9Z', mx: true }], cajaPlacas: [{ estado: 'CA', placa: '1BB2222' }], cajaEco: 'B10', sellos: ['0001', '0002'], puerto: '2608 SAN LUIS, AZ', partidas: [{ valor: 7750, cant: 1000, unidad: 'BDL', peso: 12701, enKilos: true, desc: 'ROMAINE LETTUCE HEARTS 12X3' }], entrega: ['FRESH EXPRESS', 'CATTLE DRIVE', 'YUMA AZ 64900'], ...x });
const tablas = { fracciones: [], precios: [['Fresh Express', 'Romaine', '12x3', '', '', '$7.75', 'Ctn']] };
const revisar = (b, f, m) => {
  const docs = [{ tipo: 'bol', t: 1, d: b }, { tipo: 'correo', t: 1, d: { sellos: ['0001', '0002'], puerto: 'SAN LUIS' } }, { tipo: 'factura', t: 2, d: f }];
  if (m) docs.push({ tipo: 'manifiesto', t: 3, d: m });
  return evaluar('900001', { 900001: acumular(null, docs) }, tablas);
};
const campos = r => r.hallazgos.map(h => h.n + ':' + h.campo);
const carga = x => ({ partidas: [{ ...man().partidas[0], ...x }] });

test('todo coincide (acentos, placas mexicanas y código postal no avisan)', () => {
  const r = revisar(bol(), fac(), man());
  assert.deepEqual([campos(r.factura), campos(r.manifiesto), r.nivel], [[], [], 'ok']);
});
test('factura: kilos, cajas, fracción, precio y producto', () => {
  assert.deepEqual(campos(revisar(bol(), fac({ kgAduana: 16722, precioAduana: 0.46346 })).factura), ['e:Kilos']);
  assert.deepEqual(campos(revisar(bol(), fac({ cant: 999, importe: 7742.25, usdAduana: 7742.25 })).factura), ['e:Importe de aduana', 'e:Total', 'e:Cajas']);
  assert.deepEqual(campos(revisar(bol(), fac({ fraccion: '0704100399' })).factura), ['e:Fracción']);
  assert.deepEqual(campos(revisar(bol(), fac({ desc: 'Iceberg Lettuce Hearts 12x3PE56c FEX Regular' })).factura), ['e:Descripción']);
  assert.deepEqual(campos(revisar(bol(), fac({ desc: 'Romaine Lettuce Hearts 12x3PE63c FEX Regular' })).factura), ['r:Descripción']);
});
test('manifiesto: tarimas en vez de cajas es error', () => assert.deepEqual(campos(revisar(bol(), fac(), man(carga({ cant: 20 }))).manifiesto), ['e:Bultos']));
test('manifiesto: LETTUCE a secas se acepta con marca; otro producto es error', () => {
  assert.deepEqual(campos(revisar(bol(), fac(), man(carga({ desc: 'LETTUCE' }))).manifiesto), ['r:Descripción']);
  assert.deepEqual(campos(revisar(bol(), fac(), man(carga({ desc: 'ICEBERG LETTUCE' }))).manifiesto), ['e:Descripción']);
  assert.deepEqual(campos(revisar(bol(), fac(), man(carga({ desc: 'ROMAINE LETTUCE' }))).manifiesto), []);
});
test('manifiesto: valor, peso, sellos, chofer, placas, caja y destino', () => {
  const m = x => campos(revisar(bol(), fac(), man(x)).manifiesto);
  assert.deepEqual(m(carga({ valor: 1 })), ['e:Valor']);
  assert.deepEqual(m(carga({ peso: 13000 })), ['e:Peso']);
  assert.deepEqual(m({ sellos: ['0001', '0003'] }), ['e:Sellos']);
  assert.deepEqual(m({ chofer: 'JUANA PEREZ LOPEZ' }), ['e:Chofer']);
  assert.deepEqual(m({ truck: [{ estado: 'BCN', placa: '99ZZ9Z', mx: true }] }), ['e:Placas del tracto']);
  assert.deepEqual(m({ cajaPlacas: [{ estado: 'CA', placa: '1BB2223' }] }), ['e:Placas de la caja']);
  assert.deepEqual(m({ cajaEco: 'B11' }), ['e:Económico de la caja']);
  assert.deepEqual(m({ entrega: ['FRESH EXPRESS', '900 BLANCO', 'SALINAS CA 93901'] }), ['e:Destino']);
});
test('placa sin diagonal en el BOL', () => assert.deepEqual(campos(revisar(bol({ truck: { texto: 'F1AA11111 CA', eco: '', placa: '', estado: 'CA' } }), fac(), man()).manifiesto), []));
test('dato ilegible nunca pasa en silencio', () => assert.equal(revisar(bol(), fac(), man({ partidas: [], chofer: '' })).manifiesto.nivel, 'revisar'));
test('avisos: error una sola vez y aviso al corregirse', () => {
  const mal = revisar(bol(), fac(), man({ cajaEco: 'B11' })), bien = revisar(bol(), fac(), man());
  assert.equal(avisos('900001', null, mal).length, 1);
  assert.equal(avisos('900001', mal, mal).length, 0);
  assert.match(avisos('900001', mal, bien)[0].titulo, /corregido/);
  assert.equal(avisos('900001', null, bien).length, 0);
});
test('sello cambiado solo por correo: vale el más reciente', () => {
  const e = acumular(null, [{ tipo: 'bol', t: 1, d: bol() }, { tipo: 'factura', t: 1, d: fac() }, { tipo: 'correo', t: 5, d: { sellos: ['0009', '0002'], puerto: '' } }, { tipo: 'manifiesto', t: 6, d: man({ sellos: ['0009', '0002'] }) }]);
  assert.equal(evaluar('900001', { 900001: e }, tablas).manifiesto.nivel, 'ok');
});
test('lectura de textos', () => {
  assert.deepEqual(sosDe('SO3900001 PARA CRUCE'), ['900001']);
  assert.deepEqual(sellosDe('SEAL1: 111111\nSEAL1 :222222'), ['111111', '222222']);
  assert.equal(textoNuevo('CAMBIO\n\nEl mar, 22 dic 2026 a la(s) 7:40\nSEAL 1: 1').trim(), 'CAMBIO');
  assert.equal(leerFactura('<cfdi:Emisor Rfc="OTRO"/>'), null);
});

test('precios extra: se suman a la hoja, y la hoja manda si ya los tiene', () => {
  const { conPreciosExtra } = require('../lib/revision');
  const extra = JSON.stringify([['Baloian', 'Cauliflower', 1.23, 'Ctn'], ['Fresh Express', 'Romaine', 9.99, 'Ctn']]);
  const r = conPreciosExtra(tablas, extra).precios;
  assert.equal(r.length, tablas.precios.length + 1);
  assert.equal(r[r.length - 1][5], '1.23');
  assert.equal(conPreciosExtra(tablas, 'mal'), tablas);
  assert.equal(conPreciosExtra({ precios: null }, extra).precios, null);
});
