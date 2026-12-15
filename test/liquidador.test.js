import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { requiereModulo } from "../src/auth/middleware.js";
import { costoConMerma, desglosar, sugerir } from "../src/liquidador/calculo.js";
import { consultarFiltros } from "../src/liquidador/consultas.js";
import { conMargenBajo, etiquetasPorTienda, ivaDelTipo, leerItem, leerPublicacion, margenVendido, preciosPorUnidad, resumirCompra } from "../src/liquidador/reglas.js";
import { rutasLiquidador, RUTAS_LIQUIDADOR } from "../src/liquidador/rutas.js";
import { crearServicio } from "../src/liquidador/servicio.js";
import { armarPlano, crearSiesa } from "../src/liquidador/siesa.js";

const HOY = "2026-12-15";
const ID = "3f2c1a90-1111-4222-8333-444455556666";

/* ── Cálculo: MISMA tabla en el front (calculo.test.js) ─────────────────── */
test("el margen se calcula sobre la venta sin IVA, con el ICO de los dos lados", () => {
  // Harina 5 %, sin ICO. Pilsen P6 y cigarrillos: renglones reales de caja.
  assert.deepEqual(desglosar({ precio: 1190, costo: 750, iva: 19 }), { sinIva: 1000, valorIva: 190, utilidad: 250, margen: 25 });
  assert.deepEqual(desglosar({ precio: 22500, costo: 17738.52, iva: 19, ico: 3197 }), { sinIva: 19418.01, valorIva: 3081.99, utilidad: 1679.49, margen: 8.65 });
  assert.equal(desglosar({ precio: 5950, costo: 4198.4, iva: 19, ico: 2601 }).margen, 22.47);
  assert.equal(desglosar({ precio: 1190, costo: 1250, iva: 19 }).margen, -25);
  assert.throws(() => desglosar({ precio: 500, costo: 100, iva: 19, ico: 500 }), /ICO/);
  assert.throws(() => desglosar({ precio: 500, costo: null, iva: 19 }), /Costo/);
});

test("el sugerido cumple el objetivo y redondea hacia arriba", () => {
  assert.equal(sugerir({ costo: 750, iva: 19, objetivo: 25, redondeo: 50 }), 1200);
  assert.equal(sugerir({ costo: 750, iva: 19, objetivo: 25, redondeo: 10 }), 1190);
  assert.equal(sugerir({ costo: 1000, iva: 0, metodo: "recargo", objetivo: 30 }), 1300);
  for (const ico of [0, 3197]) {
    const precio = sugerir({ costo: 17738.52, iva: 19, ico, objetivo: 22 });
    assert.equal(precio % 50, 0);
    assert.ok(desglosar({ precio, costo: 17738.52, iva: 19, ico }).margen >= 22);
    assert.ok(desglosar({ precio: precio - 50, costo: 17738.52, iva: 19, ico }).margen < 22);
  }
  assert.equal(costoConMerma(900, 10), 1000);
  assert.throws(() => sugerir({ costo: 400, iva: 19, ico: 500, objetivo: 20 }), /ICO/);
});

/* ── Reglas ─────────────────────────────────────────────────────────────── */
test("el IVA sale del tipo de inventario y no se adivina", () => {
  assert.equal(ivaDelTipo("INVENTARIO ABARROTES GRAVADO 5%"), 5);
  assert.equal(ivaDelTipo("INVENTARIO CERVEZAS 19%"), 19);
  assert.equal(ivaDelTipo("INVENTARIO CARNES EXENTO"), 0);
  assert.equal(ivaDelTipo("INVENTARIO OTROS"), null);
});

test("vigente es la última activación que ya llegó; un precio inactivado no revive el anterior", () => {
  const f = (o) => ({ um: "UND", precio: 1000, desde: "2026-01-01", hasta: null, actualizado: "", id: 1, ...o });
  const r = preciosPorUnidad([
    f({ desde: "2022-10-26", precio: 2500 }), f({ desde: "2026-09-12", precio: 3200 }), f({ desde: "2026-12-20", precio: 3400 }),
    f({ um: "P6", precio: 100 }), f({ um: "P6", precio: 200, desde: "2026-02-01", hasta: "2026-03-01" }),
  ], HOY);
  assert.deepEqual(r.UND, { precio: 3200, desde: "2026-09-12", programado: { precio: 3400, desde: "2026-12-20" } });
  assert.equal(r.P6.precio, null);
});

test("el costo de una compra se arma como en SIESA: sin IVA y con ICO", () => {
  const c = resumirCompra({ fecha: "2026-12-09", um: "P6", cantidad: 2352, bruto: 4627540, descuentos: 0, ico: 1196694, otros: 0 });
  assert.equal(c.costo, 2476.29); // = ultimocostounitario de SIESA
});

test("margen bajo: por debajo del mínimo del grupo, primero donde más plata falta", () => {
  const v = (item, ventas, costo, o = {}) => ({ item, ventas, costo, impuestos: ventas * 0.19, tipo: "INVENTARIO 19%", grupo: "32-GRANOS", ...o });
  assert.equal(margenVendido(v("1", 1000, 900), 19), 10);
  assert.equal(margenVendido(v("1", 1000, 0), 19), null);
  assert.equal(margenVendido(v("1", 1000, 900), null), null);
  const ventas = [v("poco", 1000, 990), v("mucho", 100000, 90000), v("bien", 1000, 800), v("sinIva", 1000, 990, { tipo: "OTRO" }), v("sinCosto", 1000, 0)];
  assert.deepEqual(conMargenBajo(ventas, {}), ["mucho", "poco"]);
  assert.deepEqual(conMargenBajo(ventas, { "32-GRANOS": 5 }), ["poco"]);
});

test("etiquetas: vale el último precio publicado para ese día y se omite lo que no cambia", () => {
  const p = (item, lineas) => ({ item, descripcion: `Producto ${item}`, lineas });
  const l = (lista, precio, precioAnterior = 1000) => ({ lista, um: "UND", precio, precioAnterior, margen: 20, ico: 0 });
  const tiendas = etiquetasPorTienda([p("1", [l("P01", 1200), l("P02", 1200)]), p("1", [l("P01", 1300), l("P02", 1000)])]);
  assert.deepEqual(tiendas, [{ lista: "P01", nombre: "Copacabana Principal", cambios: [{ item: "1", descripcion: "Producto 1", um: "UND", precioAnterior: 1000, precio: 1300 }] }]);
});

test("filtros: cada lista se acota con los otros filtros, no con el propio", async () => {
  let consulta;
  const pool = { query: async (sql, valores) => { consulta = { sql, valores }; return { rows: [{ filtro: "marcas", valor: "COLANTA", total: 3 }] }; } };
  const salida = await consultarFiltros(pool, { negocio: "Fruver", marca: "COLANTA" });
  assert.deepEqual(salida, { negocios: [], proveedores: [], marcas: [{ valor: "COLANTA", total: 3 }], grupos: [], subgrupos: [] });
  assert.deepEqual(consulta.valores, ["Fruver", "COLANTA"]);
  const lista = (nombre) => consulta.sql.split("SELECT '").find((p) => p.startsWith(nombre));
  assert.match(lista("marcas"), /negocio = \$1/);
  assert.doesNotMatch(lista("marcas"), /marca = \$2/);
  assert.match(lista("grupos"), /negocio = \$1 AND marca = \$2/);
});

const solicitud = (o = {}) => ({
  id: ID, item: "2582", fechaActivacion: "2026-12-16",
  lineas: [{ lista: "P01", um: "P6", precio: 19900, ico: 3053, precioAnterior: 18900 }], ...o,
});

test("la solicitud se valida antes de tocar nada", () => {
  assert.equal(leerItem("0002582"), "2582");
  assert.equal(leerItem("2582 or 1=1"), null);
  assert.equal(leerPublicacion(solicitud(), HOY).lineas[0].um, "P6");
  assert.throws(() => leerPublicacion(solicitud({ fechaActivacion: "2026-12-14" }), HOY), /anterior a hoy/);
  assert.throws(() => leerPublicacion(solicitud({ fechaActivacion: "2026-02-30" }), HOY), /no es válida/);
  assert.throws(() => leerPublicacion(solicitud({ fechaActivacion: "2028-01-01" }), HOY), /90 días/);
  const con = (l) => solicitud({ lineas: [{ ...solicitud().lineas[0], ...l }] });
  assert.throws(() => leerPublicacion(con({ lista: "P90" }), HOY), /no es de una tienda/);
  assert.throws(() => leerPublicacion(con({ precio: 19900.5 }), HOY), /entero/);
  assert.throws(() => leerPublicacion(con({ precio: "19900" }), HOY), /entero/);
  assert.throws(() => leerPublicacion(con({ ico: 20000 }), HOY), /ICO/);
  assert.throws(() => leerPublicacion(solicitud({ lineas: [solicitud().lineas[0], solicitud().lineas[0]] }), HOY), /repetido/);
});

/* ── Conector ───────────────────────────────────────────────────────────── */
test("el plano usa los nombres y anchos exactos del conector 265127", () => {
  const plano = armarPlano({ item: "2582", fechaActivacion: "2026-12-16", lineas: [
    { lista: "P01", um: "P6", precio: 19900, ico: 3053 }, { lista: "P02", um: "UND", precio: 3400, ico: 0 }] });
  assert.deepEqual(plano, {
    Precios: [
      { "COD LISTA DE PRECIOS": "P01", "COD ITEM": "2582", "FECHA ACTIVACION AAAAMMDD": "20261216", "U.M.": "P6", PRECIO: "000000000019900.0000" },
      { "COD LISTA DE PRECIOS": "P02", "COD ITEM": "2582", "FECHA ACTIVACION AAAAMMDD": "20261216", "U.M.": "UND", PRECIO: "000000000003400.0000" },
    ],
    "Impuestos en valor": [
      { COD_LISTA_PRECIOS: "P01", COD_ITEM: "2582", "FECHA_ACTIVACION AAAAMMDD": "20261216", COD_UN_MEDIDA: "P6", VALOR_ICO: "000000000003053.0000" },
    ],
  });
  assert.equal(plano.Precios[0].PRECIO.length, 20);
  // Sin ICO, la sección no viaja: SIESA rechaza las vacías.
  assert.deepEqual(Object.keys(armarPlano({ item: "1", fechaActivacion: HOY, lineas: [{ lista: "P01", um: "UND", precio: 100, ico: 0 }] })), ["Precios"]);
});

const env = { CONNI_KEY: "k", CONNI_TOKEN: "t" };
const respuesta = (filas, status = 200) => new Response(JSON.stringify(
  Array.isArray(filas) ? { codigo: 0, detalle: { Table: filas } } : filas), { status });
const fila = (o) => ({ f120_id: 2582, f126_id_cia: 1, f126_id_lista_precio: "P01", f126_id_unidad_medida: "UND ", f126_precio: 1, f126_fecha_activacion: "2026-01-01T00:00:00", f126_rowid: 1, ...o });

test("un historial largo se parte por fechas y NUNCA se pagina", async () => {
  // 900 precios diarios: la consulta entera no entra en una página.
  const todas = Array.from({ length: 900 }, (_, i) => fila({
    f126_rowid: i, f126_precio: 1000 + i, f126_fecha_activacion: new Date(Date.parse("2024-06-29T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 19),
    f126_id_unidad_medida: i < 5 ? "P6" : "UND",
  }));
  const pedidos = [];
  const siesa = crearSiesa({ env, fetchImpl: async (url) => {
    const p = new URL(url).searchParams;
    pedidos.push(p.get("paginacion"));
    const [, desde, hasta] = /activacion>=''([\d-]+)'' and f126_fecha_activacion<''([\d-]+)''/.exec(p.get("parametros")) ?? [null, "0000", "9999"];
    const filas = todas.filter((f) => f.f126_fecha_activacion.slice(0, 10) >= desde && f.f126_fecha_activacion.slice(0, 10) < hasta);
    return filas.length ? respuesta(filas.slice(0, 100)) : respuesta({ codigo: 1, detalle: "No se encontraron registros, por favor verifique." }, 400);
  } });
  const filas = await siesa.leerPreciosLista("2582", "P01", { hoy: HOY, unidades: ["UND", "P6"] });
  assert.equal(filas.length, 900);
  assert.equal(new Set(filas.map((f) => f.id)).size, 900);
  assert.deepEqual([...new Set(pedidos)], ["numPag=1|tamPag=100"]);
  // Si ya aparecieron todas las presentaciones, no lee los años viejos.
  const antes = pedidos.length;
  await siesa.leerPreciosLista("2582", "P01", { hoy: HOY, unidades: ["UND"] });
  assert.ok(pedidos.length - antes < antes);
});

test("un filtro que SIESA no entiende es un error, no una lista vacía", async () => {
  const siesa = crearSiesa({ env, fetchImpl: async () => respuesta([{ alerta: "Por favor verifique los filtros enviados." }]) });
  await assert.rejects(siesa.leerPreciosLista("2582", "P01", { hoy: HOY }), /no aceptó el filtro/);
  await assert.rejects(crearSiesa({ env: {} }).leerUnidades("1"), /no tiene configurado/);
});

test("el ICO se busca entre lo más reciente y para cuando lo encuentra", async () => {
  const f = (o) => ({ Item: 2582, Lista: "P01", UM: "P6  ", FechaActivacion: "2026-12-16T00:00:00", Impuesto: "ICO ", Valor: 3053, ...o });
  const relleno = Array.from({ length: 999 }, () => f({ Item: 1 }));
  const paginas = [[...relleno, f({ FechaActivacion: "2026-09-12T00:00:00", Valor: 2909 })], [...relleno, f()], [f({ UM: "UND", Impuesto: null, Valor: null })]];
  const pedidos = [];
  const siesa = crearSiesa({ env, fetchImpl: async (url) => {
    const p = new URL(url).searchParams;
    assert.equal(p.get("descripcion"), "merkahorro__precios_ico");
    assert.equal(p.has("parametros"), false); // la consulta propia los rechaza
    pedidos.push(p.get("paginacion"));
    return respuesta(paginas[pedidos.length - 1]);
  } });
  assert.deepEqual(await siesa.leerIcoLista("2582", "2026-12-16", ["P01/P6"]), { "P01/P6": 3053 });
  assert.equal(pedidos.length, 2);
  pedidos.length = 0;
  assert.deepEqual(await siesa.leerIcoLista("2582", "2026-12-16", ["P01/P6", "P01/UND"]), { "P01/P6": 3053, "P01/UND": null });
});

test("publicar distingue aceptado, rechazado e incierto", async () => {
  const con = (fetchImpl) => crearSiesa({ env, fetchImpl }).publicar({ Precios: [] });
  let url;
  assert.equal((await con(async (u) => { url = new URL(u); return respuesta({ codigo: 0, mensaje: "Importacion exitosa" }); })).resultado, "aceptado");
  assert.equal(url.searchParams.get("idDocumento"), "265127");
  const rechazo = await con(async () => respuesta({ codigo: 1, detalle: [{ f_valor: "Item:2582", f_detalle: "La unidad no existe" }] }));
  assert.deepEqual([rechazo.resultado, rechazo.detalle], ["rechazado", "Item:2582: La unidad no existe"]);
  assert.equal((await con(async () => { throw new Error("timeout"); })).resultado, "incierto");
  assert.equal((await con(async () => new Response("<html>", { status: 504 }))).resultado, "incierto");
});

/* ── Flujo de publicación ───────────────────────────────────────────────── */
function montar({ envio = true, vigente = 18900, resultado = { resultado: "aceptado", respuesta: { codigo: 0 } }, queda = true, icoCompra = 1196694, icos = async () => ({ "P01/P6": 3053 }) } = {}) {
  const guardadas = new Map();
  const enviados = [];
  const pool = {
    query: async (sql, v = []) => {
      if (/FROM maestro WHERE item = \$1/.test(sql)) return { rows: [{ item: "2582", descripcion: "PILSEN", grupo: "41-LICORES", tipo: "INVENTARIO CERVEZAS 19%", activo: true, costoPromedio: 2534.59, ultimoCosto: 2476.29 }] };
      if (/merkahorro_siesa\.compras/.test(sql)) return { rows: [{ fecha: "2026-12-09", documento: "CEA-1", um: "P6", cantidad: 2352, bruto: 4627540, descuentos: 0, ico: icoCompra, otros: 0 }] };
      if (/INSERT INTO liquidador\.publicaciones/.test(sql)) {
        if (guardadas.has(v[0])) throw Object.assign(new Error("dup"), { code: "23505" });
        guardadas.set(v[0], { id: v[0], item: v[1], fechaActivacion: v[3], estado: v[4], lineas: JSON.parse(v[8]), usuario: v[12] });
        return { rows: [] };
      }
      if (/WHERE id = \$1$/.test(sql.trim()) && /SELECT/.test(sql)) return { rows: guardadas.has(v[0]) ? [guardadas.get(v[0])] : [] };
      if (/SET estado = \$2/.test(sql)) { Object.assign(guardadas.get(v[0]), { estado: v[1], detalle: v[2] }); return { rows: [] }; }
      return { rows: [] };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  };
  const siesa = {
    envioActivo: () => envio,
    leerUnidades: async () => [{ um: "UND", factor: 1 }, { um: "P6", factor: 6 }],
    leerCostosBodega: async () => ({}),
    leerPreciosLista: async () => [
      { um: "P6", precio: vigente, desde: "2026-09-12", hasta: null, actualizado: "", id: 1 },
      ...(enviados.length && queda ? [{ um: "P6", precio: 19900, desde: "2026-12-16", hasta: null, actualizado: "", id: 2 }] : []),
    ],
    leerIcoLista: icos,
    publicar: async (plano) => {
      // El registro tiene que existir ANTES de llamar a SIESA.
      assert.equal(guardadas.get(ID)?.estado, "enviando");
      enviados.push(plano);
      return resultado;
    },
  };
  const servicio = crearServicio({ pool, siesa, ahora: () => new Date("2026-12-15T15:00:00Z"), log() {} });
  const publicar = (o) => servicio.publicar(leerPublicacion(solicitud(o), HOY), { userId: "u1", email: "a@b.c" });
  return { publicar, servicio, guardadas, enviados, pool, siesa };
}

test("publica, relee SIESA y confirma; repetir el mismo envío no manda dos veces", async () => {
  const m = montar();
  const p = await m.publicar();
  assert.equal(p.estado, "confirmada");
  assert.match(p.detalle, /Precios e ICO comprobados/);
  assert.equal(p.lineas[0].factor, 6);
  assert.equal(p.lineas[0].margen, 11.64); // contra el costo más alto: 2.534,59 × 6
  assert.equal(m.enviados[0]["Impuestos en valor"].length, 1);
  assert.equal((await m.publicar()).id, ID);
  assert.equal(m.enviados.length, 1);
});

test("con el envío apagado queda simulada y SIESA no se entera", async () => {
  const m = montar({ envio: false });
  assert.equal((await m.publicar()).estado, "simulada");
  assert.equal(m.enviados.length, 0);
});

test("aceptado pero sin el precio en SIESA = sin confirmar, y verificar no reenvía", async () => {
  const m = montar({ queda: false });
  const p = await m.publicar();
  assert.equal(p.estado, "sin_confirmar");
  assert.match(p.detalle, /P01 P6/);
  assert.equal((await m.servicio.verificar(ID)).estado, "sin_confirmar");
  assert.equal(m.enviados.length, 1);
  assert.equal((await montar({ resultado: { resultado: "rechazado", detalle: "x" } }).publicar()).estado, "rechazada");
  assert.equal((await montar({ resultado: { resultado: "incierto", detalle: "x" } }).publicar()).estado, "incierta");
});

test("solo confirma si el ICO quedó como se envió", async () => {
  for (const [icos, detalle] of [
    [async () => ({ "P01/P6": 509 }), /se envió \$3\.053 y SIESA tiene \$509/],
    [async () => ({ "P01/P6": null }), /SIESA tiene \$0/],
    [async () => ({}), /no se encontró el ICO de: P01 P6/],
    [async () => { throw new Error("401"); }, /no se pudo releer el ICO/],
  ]) {
    const p = await montar({ icos }).publicar();
    assert.equal(p.estado, "sin_confirmar");
    assert.match(p.detalle, detalle);
  }
});

test("no publica si el precio cambió, si falta el ICO o si vende a pérdida sin motivo", async () => {
  const linea = solicitud().lineas[0];
  for (const [opciones, cambios, error] of [
    [{ vigente: 18500 }, {}, /cambió en SIESA/],
    [{}, { lineas: [{ ...linea, ico: 0 }] }, /impuesto al consumo/],
    [{}, { lineas: [{ ...linea, precio: 15000 }] }, /por debajo del costo/],
    [{}, { lineas: [{ ...linea, um: "P24" }] }, /no existe para este producto/],
  ]) {
    const m = montar(opciones);
    await assert.rejects(m.publicar(cambios), error);
    assert.equal(m.enviados.length, 0);
    assert.equal(m.guardadas.size, 0);
  }
  const m = montar();
  await m.publicar({ motivo: "Liquidación por vencimiento", lineas: [{ ...linea, precio: 15000 }] });
  assert.equal(m.enviados.length, 1);
});

/* ── Permisos ───────────────────────────────────────────────────────────── */
test("consultar no alcanza para publicar, y sin sesión no se ve nada", async () => {
  const { pool, siesa, enviados } = montar();
  const accesos = { ver: ["/liquidador-precios"], publicar: ["/liquidador-publicar"], otro: ["/traslados"] };
  const app = express();
  app.use(express.json());
  app.use("/x", requiereModulo(RUTAS_LIQUIDADOR, { modo: "enforce", log() {}, resolverAcceso: async (t) => ({ role: "x", rutasPersonales: accesos[t], email: t }) }), rutasLiquidador(pool, { siesa }));
  const servidor = app.listen(0);
  try {
    const pedir = (ruta, token, opciones = {}) => fetch(`http://127.0.0.1:${servidor.address().port}/x${ruta}`, {
      ...opciones, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) } });
    assert.equal((await pedir("/items/2582")).status, 401);
    assert.equal((await pedir("/items/2582", "otro")).status, 403);
    const ver = await pedir("/items/2582", "ver");
    assert.equal(ver.headers.get("cache-control"), "no-store");
    assert.equal((await ver.json()).data.puedePublicar, false);
    assert.equal((await (await pedir("/items/2582", "publicar")).json()).data.puedePublicar, true);
    const cuerpo = { method: "POST", body: JSON.stringify(solicitud()) };
    assert.equal((await pedir("/publicaciones", "ver", cuerpo)).status, 403);
    assert.equal((await pedir("/politicas", "ver", { method: "PUT", body: "{}" })).status, 403);
    assert.equal(enviados.length, 0);
  } finally {
    servidor.close();
  }
});
