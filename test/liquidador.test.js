import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { requiereModulo } from "../src/auth/middleware.js";
import { desglosar, sugerir } from "../src/liquidador/calculo.js";
import { cumpleBusqueda, productoProvisional, comprasDe, contarOpciones, costoPorTienda, costosDistintos, costoSinCompra, costoVigente, cumpleCambio, etiquetasPorTienda, ivaDelTipo, juntarCompras, leerItem, leerPublicacion, leerTiendas, liquidar, ordenar, politicaInicial, preciosPorUnidad, resumirCompra, SEDES, sedesDel, sedesPosibles, bodegasFueraDel, ultimaCompraViva, validarCompra, precioDeHoy,
} from "../src/liquidador/reglas.js";
import { rutasLiquidador, RUTA_LIQUIDADOR, tareaLiquidador } from "../src/liquidador/rutas.js";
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

test("el costo es la última compra, aunque SIESA la tenga y la base todavía no", () => {
  const compras = [{ fecha: "2026-12-12", documento: "DSE-1", costo: 5000, ico: 10 }, { fecha: "2026-12-10", documento: "DSE-0", costo: 4000, ico: 0 }];
  const maestro = { ultimoCosto: 3600, costoPromedio: 5031 };
  const de = (...a) => { const c = costoVigente(maestro, ...a); return [c.ultimoCosto, c.ultimaCompra, c.costoAnterior, c.ico]; };
  assert.deepEqual(de(compras), [5000, "2026-12-12", 4000, 10]);
  assert.deepEqual(de(compras, { fecha: "2026-12-15", documento: "DSE-2", costo: 6500, ico: 12 }), [6500, "2026-12-15", 5000, 12]);
  assert.deepEqual(de(compras, { fecha: "2026-12-12", documento: "DSE-1", costo: 5001 }), [5000, "2026-12-12", 4000, 10]);
  assert.deepEqual(de(compras, { fecha: "2026-12-11", documento: "DSE-9", costo: 1 }), [5000, "2026-12-12", 4000, 10]);
  assert.deepEqual(de([]), [3600, null, null, 0]); // nunca se compró: el del maestro
  // Sin compras: 0, no el costo de relleno del maestro. Un costo de verdad del maestro se respeta.
  assert.equal(costoSinCompra(costoVigente({ ultimoCosto: 1 }, [])).ultimoCosto, 0);
  assert.equal(costoSinCompra(costoVigente({}, [])).ultimoCosto, 0);
  assert.equal(costoSinCompra(costoVigente(maestro, [])).ultimoCosto, 3600);
  assert.equal(costoSinCompra(costoVigente(maestro, compras)).ultimoCosto, 5000);
});

test("margen actual y sugerido: los mismos números del Excel de Compras (2026-12-15)", () => {
  const politica = { margen: 30, minimo: 18, redondeo: 50 };
  const de = (ultimoCosto, precio) => liquidar({ ultimoCosto, precio, iva: 0, ico: 0 }, politica);
  assert.deepEqual(de(6500, 6300), { margen: -3.17, contribucion: -200, sugerido: 9300, objetivo: 30, minimo: 18, redondeo: 50 }); // mandarina extra
  assert.equal(de(4800, 5200).margen, 7.69); // tomate cherry
  assert.equal(de(5300, 5900).margen, 10.17); // cebolla roja
  assert.equal(de(5300, null).margen, null);
  assert.equal(de(null, 5900).sugerido, null);
});

test("un margen negativo da un precio por debajo del costo", () => {
  assert.equal(sugerir({ costo: 1000, iva: 0, objetivo: -25, redondeo: 50 }), 800);
});

test("Carnes se propone al 21 %", () => {
  assert.deepEqual(["12-CARNES", "40-LEGUMBRE", "05-GRANOS"].map((g) => politicaInicial(g).margen), [21, 30, 22]);
});

const compraDe = (bodega, proveedor, fecha, costo, o = {}) => ({ bodega, proveedor, fecha, costo, ico: 0, documento: "CEA-1", ...o });

test("el costo de una tienda es el de su última compra o el del CEDI; el Fruver de Villahermosa va aparte", () => {
  const compras = [compraDe("00301", "A", "2026-12-15", 1500), compraDe("00201", "A", "2026-12-14", 900), compraDe("PV009", "B", "2026-12-13", 1300), compraDe("PV001", "A", "2026-12-12", 1200)];
  assert.deepEqual([costoPorTienda(compras, "Fruver").P01, costoPorTienda(compras, "Fruver").P03, costoPorTienda(compras, "Fruver").P02], [1300, 1500, 900]);
  // Lo suyo no mueve el costo de las demás, y sin compras propias le vale el del CEDI.
  const villa = leerTiendas("P02");
  assert.deepEqual([comprasDe(compras, "Fruver", villa).map((c) => c.costo), comprasDe(compras.slice(2), "Fruver", villa).map((c) => c.costo)], [[900], [1300]]);
  assert.equal(comprasDe(compras, "Fruver", leerTiendas("P01,P02")).some((c) => c.bodega === "00201"), false);
  assert.equal(costoPorTienda(compras, "Abarrotes").P02, undefined);
  assert.equal(costoPorTienda(compras.slice(0, 2), "Carnes").P02, 900);
  assert.equal(costoPorTienda(compras.slice(0, 2), "Carnes").P01, undefined);
  assert.equal(comprasDe(compras, "Fruver").length, 3);
});

test("los distintos costos: lo último de cada proveedor en la semana, y nada si todos costaron igual", () => {
  const compras = [compraDe("PV009", "CULTTIVA", "2026-12-19", 2500), compraDe("PV009", "RENDON", "2026-12-19", 2800), compraDe("PV001", "RENDON", "2026-12-18", 2800),
    compraDe("PV009", "RENDON", "2026-12-17", 2600), compraDe("PV009", "PVARIOS", "2026-12-17", 2600), compraDe("PV009", "PVARIOS", "2026-12-17", 2400), compraDe("PV009", "VIEJO", "2026-12-12", 9000)];
  assert.deepEqual(costosDistintos(compras).map((c) => [c.proveedor, c.costo, c.lugares.join()]),
    [["CULTTIVA", 2500, "CEDI"], ["RENDON", 2800, "CEDI,Copacabana Principal"], ["PVARIOS", 2600, "CEDI"], ["PVARIOS", 2400, "CEDI"]]);
  assert.deepEqual(costosDistintos([compraDe("PV001", "A", "2026-12-19", 6583), compraDe("00301", "B", "2026-12-19", 6590)]), []);
  assert.deepEqual(costosDistintos([]), []);
});

test("las compras en vivo van primero y no se repiten con las de la base", () => {
  const juntas = juntarCompras([compraDe("PV001", "A", "2026-12-15", 1000), compraDe("PV001", "A", "2026-12-14", 900)],
    [compraDe("PV001", "A", "2026-12-15", 1000.2, { orden: 1 }), compraDe("PV001", "B", "2026-12-15", 1100, { orden: 2 })]);
  assert.deepEqual(juntas.map((c) => [c.proveedor, c.costo]), [["B", 1100], ["A", 1000.2], ["A", 900]]);
  assert.deepEqual(juntarCompras(undefined, null), []);
});

test("costo subió y bajó se miden contra la compra anterior; margen bajo, contra el mínimo", () => {
  const p = (ultimoCosto, costoAnterior, margen = 20) => ({ ultimoCosto, costoAnterior, margen, minimo: 18 });
  assert.equal(cumpleCambio(p(6500, 5000), "subio"), true);
  assert.equal(cumpleCambio(p(5050, 5000), "subio"), false);
  assert.equal(cumpleCambio(p(4000, 5000), "bajo"), true);
  assert.equal(cumpleCambio(p(4000, null), "bajo"), false);
  assert.equal(cumpleCambio(p(1, 1, 10), "margen"), true);
  assert.equal(cumpleCambio(p(1, 1, null), "margen"), false);
  assert.equal(cumpleCambio(p(1, 1), ""), true);
});

test("el listado va de menor a mayor margen; sin dato después y lo liquidado al final", () => {
  const p = (descripcion, margen, o = {}) => ({ descripcion, margen, contribucion: margen, ultimaCompra: null, ...o });
  const lista = [p("sin dato", null), p("alto", 30, { ultimaCompra: "2026-12-01" }), p("hecho", -9, { liquidado: "2026-12-15" }), p("bajo", -2, { ultimaCompra: "2026-12-10" })];
  const nombres = (orden) => ordenar(lista, orden).map((x) => x.descripcion);
  assert.deepEqual(nombres(undefined), ["bajo", "alto", "sin dato", "hecho"]);
  assert.deepEqual(nombres("-margen"), ["alto", "bajo", "sin dato", "hecho"]);
  assert.deepEqual(nombres("-fecha"), ["bajo", "alto", "sin dato", "hecho"]);
  assert.deepEqual(nombres("producto"), ["alto", "bajo", "sin dato", "hecho"]);
  assert.deepEqual(nombres("constructor"), nombres("margen"));
});

test("al buscar un código va primero el que más coincide y, entre iguales, el creado más reciente", () => {
  const p = (item, creado = null, extra) => ({ item, creado, descripcion: `P${item}`, margen: 1, ...extra });
  const lista = [p("10030"), p("14500"), p("4512"), p("10045"), p("18045", "2026-12-21T17:08"), p("45", null, { liquidado: "2026-12-20" })];
  assert.deepEqual(ordenar(lista, "coincidencia", "045").map((x) => x.item), ["45", "18045", "10045", "4512", "14500", "10030"]);
  assert.deepEqual(ordenar([p("1"), p("2", "2026-12-20T10:00"), p("3", "2026-12-21T17:08")], "-creado").map((x) => x.item), ["3", "2", "1"]);
});

test("validar una compra: lo que deja el precio de caja contra el mínimo del grupo", () => {
  const con = (margen, contribucion = 100) => validarCompra({ margen, contribucion, minimo: 12 });
  assert.deepEqual([con(20), con(5), con(-3, -10), con(null)], ["cumple", "bajo", "perdida", "sin_venta"]);
});

test("compras en vivo: cada bodega, proveedor y día, por unidad aunque llegue en paquete, sin bonificadas", async () => {
  const f = (o) => ({ Bodega: "PV009 ", Item: 5065, Documento: "DSE-00032872", Fecha: "2026-12-15T00:00:00", Cantidad_inv: 161, UM_inv: "KL", Costo_promedio_uni: 6500, RowIdMovimiento: 9, Valor_subtotal_local: 6500, Vlr_imp_ICO: 0, Vlr_imp_IBUAA: 0, Vlr_imp_IPCU: 0, Proveedor: "900 - FRUTAS - SAS", ...o });
  // CEA-00369672: 24 paquetes P2 a 9.353,70; SIESA tiene el costo de la unidad en 4.676,83.
  const lavaloza = { Item: 8971, Documento: "CEA-00369672", Cantidad_inv: 24, UM_inv: "UND", Costo_promedio_uni: 4676.83, Valor_subtotal_local: 9353.7 };
  const paginas = [[f({ Documento: "DSE-00032843", Fecha: "2026-12-12T00:00:00", Costo_promedio_uni: 5000, RowIdMovimiento: 10 }), f({ Bodega: "00201", RowIdMovimiento: 11 })], [f(), f({ Valor_subtotal_local: 0, RowIdMovimiento: 12 }), f(lavaloza)]];
  const responder = (total) => crearSiesa({ env: { CONNI_KEY: "k", CONNI_TOKEN: "t" }, fetchImpl: async (url) => {
    const n = Number(/numPag=(\d+)/.exec(new URL(url).searchParams.get("paginacion"))[1]);
    return Response.json({ codigo: 0, detalle: { "total_páginas": total, Datos: paginas[n - 1] } });
  } });
  const vivas = await responder(2).leerComprasVivas();
  assert.deepEqual(vivas.get("5065").find((c) => c.documento === "DSE-00032872" && c.bodega === "PV009"), { fecha: "2026-12-15", documento: "DSE-00032872", orden: 9, costo: 6500, bodega: "PV009", ico: 0, proveedor: "FRUTAS - SAS", um: "KL", unidades: 161 });
  assert.deepEqual(vivas.get("5065").map((c) => c.bodega).sort(), ["00201", "PV009", "PV009"]);
  // Las compras de Villahermosa cuentan para el costo general solo en Carnes.
  assert.equal(ultimaCompraViva(vivas.get("5065"), "Fruver").bodega, "PV009");
  assert.equal(ultimaCompraViva(vivas.get("5065"), "Carnes").bodega, "00201");
  assert.deepEqual([vivas.get("8971")[0].costo, vivas.get("8971")[0].unidades], [4676.83, 48]);
  // Con 30 días son 50 páginas: se avisa en vez de tener a SIESA cuatro minutos ocupada.
  await assert.rejects(responder(50).leerComprasVivas(), /acortarle los días/);
});

test("Villahermosa se liquida en Carnes con las demás, en Fruver solo si se elige sola, y en Abarrotes no", () => {
  const listas = (negocio) => sedesDel(negocio).map((s) => s.lista);
  assert.equal(listas("Carnes").includes("P02"), true);
  assert.equal(listas("Fruver").includes("P02") || listas("Abarrotes").includes("P02") || listas(null).includes("P02"), false);
  assert.deepEqual(["Fruver", "Abarrotes"].map((n) => sedesDel(n, leerTiendas("P02")).length), [1, 0]);
  assert.deepEqual(sedesDel("Fruver", leerTiendas("P01,P02")).map((s) => s.lista), ["P01"]);
  assert.deepEqual(["Fruver", "Carnes", "Abarrotes"].map((n) => sedesPosibles(n).find((s) => s.lista === "P02")?.aparte), [true, undefined, undefined]);
  assert.equal(sedesPosibles("Abarrotes").length, SEDES.length - 1);
  assert.equal(listas("Fruver").length, SEDES.length - 1);
  assert.deepEqual([bodegasFueraDel("Carnes"), bodegasFueraDel("Fruver")], [[], ["00201"]]);
  assert.throws(() => leerPublicacion(solicitud({ lineas: [{ ...solicitud().lineas[0], lista: "P09" }] }), HOY), /no es de una tienda/);
});

test("etiquetas: vale el último precio publicado para ese día y se omite lo que no cambia", () => {
  const p = (item, lineas) => ({ item, descripcion: `Producto ${item}`, lineas });
  const l = (lista, precio, precioAnterior = 1000) => ({ lista, um: "UND", precio, precioAnterior, margen: 20, ico: 0 });
  const tiendas = etiquetasPorTienda([p("1", [l("P01", 1200), l("P03", 1200)]), p("1", [l("P01", 1300), l("P03", 1000)])]);
  assert.deepEqual(tiendas, [{ lista: "P01", nombre: "Copacabana Principal", cambios: [{ item: "1", descripcion: "Producto 1", um: "UND", precioAnterior: 1000, precio: 1300 }] }]);
});

test("filtros: cada lista se acota con los otros filtros, no con el propio", () => {
  const p = (negocio, marca, grupo) => ({ negocio, marca, grupo });
  const productos = [p("Fruver", "COLANTA", "40"), p("Fruver", "OTRA", "40"), p("Carnes", "COLANTA", "12"), p("Fruver", null, "41")];
  const salida = contarOpciones(productos, { negocio: "Fruver", marca: "COLANTA" });
  assert.deepEqual(salida.marcas, [{ valor: "COLANTA", total: 1 }, { valor: "OTRA", total: 1 }]);
  assert.deepEqual(salida.negocios, [{ valor: "Carnes", total: 1 }, { valor: "Fruver", total: 1 }]);
  assert.deepEqual(salida.grupos, [{ valor: "40", total: 1 }]);
});

test("varias tiendas a la vez; vacío son todas y una que no existe es un error", () => {
  assert.deepEqual(leerTiendas("P03,P01").map((s) => s.lista), ["P01", "P03"]);
  assert.equal(leerTiendas("").length, SEDES.length);
  assert.throws(() => leerTiendas("P01,P09"), /no es válida/);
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
    const um = /unidad_medida=''(\w+)''/.exec(p.get("parametros"))?.[1];
    const filas = todas.filter((f) => f.f126_fecha_activacion.slice(0, 10) >= desde && f.f126_fecha_activacion.slice(0, 10) < hasta && (!um || f.f126_id_unidad_medida === um));
    return filas.length ? respuesta(filas.slice(0, 100)) : respuesta({ codigo: 1, detalle: "No se encontraron registros, por favor verifique." }, 400);
  } });
  const filas = await siesa.leerPreciosLista("2582", "P01", { hoy: HOY });
  assert.equal(filas.length, 900);
  assert.equal(new Set(filas.map((f) => f.id)).size, 900);
  // De la P6 solo hay precios de 2024: aparecen sin leer los años de la UND.
  const vigentes = preciosPorUnidad(await siesa.leerPreciosLista("2582", "P01", { hoy: HOY, unidades: ["UND", "P6"] }), HOY);
  assert.deepEqual([vigentes.UND.precio, vigentes.P6.precio], [preciosPorUnidad(filas, HOY).UND.precio, 1004]);
  assert.deepEqual([...new Set(pedidos)], ["numPag=1|tamPag=100"]);
  // Si ya aparecieron todas las presentaciones, no lee los años viejos.
  const antes = pedidos.length;
  await siesa.leerPreciosLista("2582", "P01", { hoy: HOY, unidades: ["UND"] });
  assert.ok(pedidos.length - antes < antes);
});

test("todas las tiendas en una consulta; si no entran completas, lista por lista", async () => {
  const con = (filas) => {
    const pedidos = [];
    return { pedidos, siesa: crearSiesa({ env, fetchImpl: async (url) => {
      const filtro = new URL(url).searchParams.get("parametros");
      pedidos.push(filtro);
      const lista = /lista_precio=''(P\d+)''/.exec(filtro)?.[1];
      const [, signo, fecha] = /activacion(<|>=)''([\d-]+)''$/.exec(filtro) ?? [];
      const salen = filas.filter((f) => (!lista || f.f126_id_lista_precio === lista)
        && (!fecha || (f.f126_fecha_activacion.slice(0, 10) < fecha) === (signo === "<")));
      return salen.length ? respuesta(salen.slice(0, 100)) : respuesta({ codigo: 1, detalle: "No se encontraron registros" }, 400);
    } }) };
  };
  const dos = [fila(), fila({ f126_id_lista_precio: "P03", f126_rowid: 2 })];
  const corto = con([...dos, fila({ f126_id_lista_precio: "P02", f126_rowid: 3 })]);
  const r = await corto.siesa.leerPrecios("2582", ["P01", "P03", "P04"], { hoy: HOY });
  assert.deepEqual([r.P01.length, r.P03.length, r.P04.length, corto.pedidos.length], [1, 1, 0, 1]);

  const viejos = Array.from({ length: 98 }, (_, i) => fila({ f126_rowid: 10 + i, f126_fecha_activacion: "2024-01-01T00:00:00" }));
  const medio = con([...dos, ...viejos]);
  assert.equal((await medio.siesa.leerPrecios("2582", ["P01", "P03"], { hoy: HOY })).P01.length, 99);
  assert.equal(medio.pedidos.length, 3);

  const largo = con([...dos, ...viejos, ...viejos.map((f) => ({ ...f, f126_id_lista_precio: "P03" }))]);
  const s = await largo.siesa.leerPrecios("2582", ["P01", "P03"], { hoy: HOY });
  assert.deepEqual([s.P01.length, s.P03.length], [99, 99]);
});

test("los creados se leen por tramos de días, y el que llena la página se parte", async () => {
  const pedidos = [];
  const fila = (id, fecha, cia = 1) => ({ f120_id_cia: cia, f120_id: id, f120_fecha_creacion: `${fecha}T17:08:08.28` });
  const siesa = crearSiesa({ env, fetchImpl: async (url) => {
    const [, a, b] = /creacion>=''([\d-]+)'' and f120_fecha_creacion<''([\d-]+)''/.exec(new URL(url).searchParams.get("parametros"));
    pedidos.push([a, b]);
    const llena = a === "2026-12-01" && b === "2026-12-21";
    const filas = llena ? Array.from({ length: 100 }, (_, i) => fila(i, a)) : b === "2026-12-23" ? [fila(18045, "2026-12-21"), fila(7, "2026-12-21", 2)] : [fila(Number(a.slice(-2)), a)];
    return Response.json({ codigo: 0, detalle: { Table: filas } });
  } });
  const creados = await siesa.leerCreados("2026-12-01", "2026-12-22");
  assert.deepEqual([...creados].map(([item, p]) => [item, p.creado]).sort(), [["1", "2026-12-01T17:08"], ["11", "2026-12-11T17:08"], ["18045", "2026-12-21T17:08"]]);
  assert.equal(pedidos.length, 4);
});

test("si SIESA está ocupada (429) se espera y se insiste", async () => {
  const esperas = [];
  let n = 0;
  const siesa = crearSiesa({ env, esperar: async (ms) => { esperas.push(ms); },
    fetchImpl: async () => (n++ < 2 ? respuesta({ detalle: "Máximo de 25 solicitudes" }, 429) : respuesta([{ f120_id: 1, f122_id_unidad: "UND", f122_factor: 1 }])) });
  assert.deepEqual(await siesa.leerUnidades("1"), [{ um: "UND", factor: 1 }]);
  assert.ok(esperas.length === 2 && esperas[1] > esperas[0]);
  n = -99;
  await assert.rejects(siesa.leerUnidades("1"), /429/);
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
function montar({ negocio, envio = true, vigente = 18900, resultado = { resultado: "aceptado", respuesta: { codigo: 0 } }, queda = true, icoCompra = 1196694, icos = async () => ({ "P01/P6": 3053 }) } = {}) {
  const guardadas = new Map();
  const enviados = [];
  const pool = {
    query: async (sql, v = []) => {
      if (/FROM maestro WHERE item = \$1/.test(sql)) return { rows: [{ item: "2582", descripcion: "PILSEN", grupo: "41-LICORES", negocio, tipo: "INVENTARIO CERVEZAS 19%", activo: true, costoPromedio: 2534.59, ultimoCosto: 2476.29 }] };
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
    leerCreados: async () => new Map(), leerModificados: async () => new Map(), leerItems: async () => new Map(), leerActivos: async () => new Set(), leerComprasVivas: async () => { throw new Error("401"); }, // sin la consulta registrada se sigue con la base
    leerPrecios: async (_item, listas) => Object.fromEntries(listas.map((lista) => [lista, [
      { um: "P6", precio: vigente, desde: "2026-09-12", hasta: null, actualizado: "", id: 1 },
      ...(enviados.length && queda ? [{ um: "P6", precio: 19900, desde: "2026-12-16", hasta: null, actualizado: "", id: 2 }] : []),
    ]])),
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

test("un producto sin compras ni precio recibe el primero en la tienda que se elija", async () => {
  const m = montar();
  const consultar = m.pool.query;
  m.pool.query = async (sql, v) => {
    if (/FROM maestro WHERE item = \$1/.test(sql)) return { rows: [{ item: "18045", descripcion: "COMBO AHORRADOR", grupo: null, negocio: "Carnes", tipo: "INVENTARIO CARNES EXENTO", activo: true, costoPromedio: null, ultimoCosto: null }] };
    if (/merkahorro_siesa\.compras/.test(sql)) return { rows: [] };
    return consultar(sql, v);
  };
  m.siesa.leerPrecios = async (_item, listas) => Object.fromEntries(listas.map((lista) => [lista, m.enviados.length ? [{ um: "UND", precio: 25000, desde: "2026-12-16", hasta: null, actualizado: "", id: 1 }] : []]));
  const p = await m.publicar({ item: "18045", lineas: [{ lista: "P11", um: "UND", precio: 25000, ico: 0, precioAnterior: null }] });
  assert.equal(p.estado, "confirmada");
  assert.equal(m.enviados.length, 1);
  assert.equal(p.lineas[0].margen, null);
});

test("un producto de Abarrotes no se publica en Villahermosa, y no se manda nada", async () => {
  const m = montar();
  const linea = solicitud().lineas[0];
  await assert.rejects(m.publicar({ lineas: [linea, { ...linea, lista: "P02" }] }), /Villahermosa no liquida productos/);
  assert.equal(m.enviados.length, 0);
});

test("el Fruver de Villahermosa se publica solo, nunca en el mismo envío que otra tienda", async () => {
  const m = montar({ negocio: "Fruver" });
  const linea = solicitud().lineas[0];
  await assert.rejects(m.publicar({ lineas: [linea, { ...linea, lista: "P02" }] }), /Villahermosa se liquida aparte en Fruver/);
  assert.equal(m.enviados.length, 0);
  await m.publicar({ lineas: [{ ...linea, lista: "P02" }] });
  assert.equal(m.enviados.length, 1);
});

test("publica, relee SIESA y confirma; repetir el mismo envío no manda dos veces", async () => {
  const m = montar();
  const p = await m.publicar();
  assert.equal(p.estado, "confirmada");
  assert.match(p.detalle, /Precios e ICO comprobados/);
  assert.equal(p.lineas[0].factor, 6);
  assert.equal(p.lineas[0].margen, 13.67); // contra la última compra: 2.476,29 × 6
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

test("no publica si el precio cambió, si falta el ICO o si vende a pérdida sin que se haya visto la alerta", async () => {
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
  // Basta con haber visto la alerta; el motivo es lo que mandaba la versión anterior de la pantalla.
  for (const aceptado of [{ bajoCosto: true }, { motivo: "Liquidación por vencimiento" }]) {
    const m = montar();
    await m.publicar({ ...aceptado, lineas: [{ ...linea, precio: 15000 }] });
    assert.equal(m.enviados.length, 1);
  }
});

test("el precio de hoy es el de la última venta, salvo que SIESA lo haya cambiado después", () => {
  const sedes = [{ lista: "P01", bodega: "PV001" }, { lista: "P03", bodega: "00301" }];
  const ventas = [{ bodega: "PV001", um: "KL", precio: 6300, fecha: "2026-12-15" }, { bodega: "00301", um: "KL", precio: 6300, fecha: "2026-12-12" }];
  const cambio = (lista, precio, desde, um = "KL") => ({ lista, um, precio, desde, hasta: null, actualizado: "", id: 1 });
  const hoyCon = (cambios) => precioDeHoy({ ventas, cambios, um: "KL", sedes, dia: "2026-12-16" });
  assert.deepEqual(hoyCon(null), { fechaPrecio: "2026-12-15", mayor: null, precio: 6300 });
  // La mandarina: se vendió ayer a 6.300 y hoy rige 8.300 en las dos tiendas.
  assert.equal(hoyCon([cambio("P01", 8300, "2026-12-16"), cambio("P03", 8300, "2026-12-16")]).precio, 8300);
  // Solo una cambió: manda la que cobra menos, y se avisa de la otra.
  assert.deepEqual([hoyCon([cambio("P01", 8300, "2026-12-16")])].map((p) => [p.precio, p.mayor]), [[6300, 8300]]);
  // Ni lo programado para mañana, ni lo anterior a la venta, ni otra presentación cambian el de hoy.
  assert.equal(hoyCon([cambio("P01", 9000, "2026-12-17"), cambio("P01", 5000, "2026-12-14"), cambio("P01", 500, "2026-12-16", "GR")]).precio, 6300);
});

test("lee los cambios de muchos productos juntos y parte el grupo si la respuesta llega llena", async () => {
  const pedidos = [];
  const fila = (item, i) => ({ f120_id: item, f126_id_cia: 1, f126_id_lista_precio: "P01", f126_id_unidad_medida: "KL", f126_precio: 100 + i, f126_fecha_activacion: "2026-12-16T00:00:00", f126_rowid: i });
  const siesa = crearSiesa({ env: { CONNI_KEY: "k", CONNI_TOKEN: "t" }, fetchImpl: async (url) => {
    const items = /in \(([\d,]+)\)/.exec(new URL(url).searchParams.get("parametros"))[1].split(",");
    pedidos.push(items.length);
    return Response.json({ codigo: 0, detalle: { Table: items.length > 8 ? Array.from({ length: 100 }, (_, i) => fila(items[0], i)) : [fila(items[0], 1)] } });
  } });
  const leidos = await siesa.leerCambios(Array.from({ length: 16 }, (_, i) => String(i + 1)), "2026-12-09");
  assert.deepEqual(pedidos, [15, 1, 8, 7]);
  assert.equal(leidos.size, 16);
  assert.deepEqual([leidos.get("1").length, leidos.get("2").length, leidos.get("9").length], [1, 0, 1]);
});

/* ── Listado y lote ─────────────────────────────────────────────────────── */
/** Un Pilsen que la caja vende por unidad y por P6, un P24 con precio que hace días no se vende, y uno que nadie mueve. */
function listado({ exacto = {}, porTienda = [], deSiesa = [], fuera = [], cambiados = [] } = {}) {
  const maestro = (item, descripcion, o = {}) => ({ item, descripcion, grupo: "41-LICORES", subgrupo: null, proveedor: "BAVARIA", marca: null, negocio: "Abarrotes", unidad: "UND", tipo: "INVENTARIO 19%", descodificado: false, costoPromedio: 2000, ultimoCosto: 2000, ...o });
  const productos = [maestro("2582", "PILSEN"), maestro("99", "QUIETO"), maestro("50", "RECIEN COMPRADO")];
  // El maestro completo trae además lo que no se liquida y el código de cada tipo de inventario.
  const completo = [...productos.map((p) => ({ ...p, codigoTipo: "ING19AB04", enLista: true })), ...fuera.map((item) => ({ ...maestro(item, "N/A"), codigoTipo: "INEXCCA01", tipo: "INVENTARIO CARNES EXENTO", enLista: false }))];
  const venta = (bodega, um, factor, precio, ico) => ({ item: "2582", bodega, um, factor, precio, ico, fecha: "2026-12-14" });
  const pool = { query: async (sql, v = []) => ({ rows: /AS "enLista"/.test(sql) ? completo : /WHERE item = \$1/.test(sql) && /FROM maestro/.test(sql) ? productos.filter((p) => p.item === v[0]).map((p) => ({ ...p, activo: true })) : /FROM maestro/.test(sql) ? (v.length ? productos.filter((p) => Array.isArray(v[0]) ? v[0].includes(p.item) : true) : productos)
    : /ventas_pdv_detalle/.test(sql) ? [venta("PV001", "UND", 1, 3200, 500), venta("PV001", "P6", 6, 18000, 3000), venta("00301", "P6", 6, 18900, 3000)]
      : /resumen_item_mensual/.test(sql) ? [{ item: "2582", bodegas: ["PV001", "00301"] }]
        : /ROUND\(costo\)/.test(sql) ? porTienda
        : /merkahorro_siesa\.compras/.test(sql) && deSiesa.some((p) => p.item === v[0]) ? [] // recién creado: sin compras
        : /merkahorro_siesa\.compras/.test(sql) ? ["2582", "50"].map((item) => ({ item, fecha: "2026-12-09", documento: "CEA-1", um: "UND", cantidad: 10, bruto: 15000, descuentos: 0, ico: 5000, otros: 0 })) : [] }) };
  const fila = (um, precio, desde = "2026-01-01") => ({ lista: "P01", um, precio, desde, hasta: null, actualizado: "", id: 1 });
  const siesa = {
    envioActivo: () => true,
    leerCreados: async () => new Map(deSiesa.filter((p) => !p.recien).map((p) => [p.item, p])), leerModificados: async () => new Map(cambiados.map((p) => [p.item, p])),
    leerItems: async (items) => new Map(deSiesa.filter((p) => items.includes(p.item)).map((p) => [p.item, p])), leerActivos: async () => new Set(deSiesa.filter((p) => p.activo).map((p) => p.item)),
    leerUnidades: async () => [{ um: "UND", factor: 1 }], leerCostosBodega: async () => ({}), leerComprasVivas: async () => new Map(),
    leerUnidadesDe: async (items) => new Map(items.map((i) => [i, i === "2582" ? [{ um: "UND", factor: 1 }, { um: "P6", factor: 6 }, { um: "P24", factor: 24 }] : [{ um: "UND", factor: 1 }]])),
    leerCambios: async (items, _desde, { soloEmpaques } = {}) => new Map(items.map((i) => [i, soloEmpaques ? [fila("P24", 70000)] : []])),
    leerPrecios: async (item, listas) => { if (exacto[item]) throw exacto[item]; return Object.fromEntries(listas.map((l) => [l, l === "P01" ? [fila("UND", 3200), fila("P6", 18000)] : []])); },
  };
  return crearServicio({ pool, siesa, ahora: () => new Date("2026-12-15T15:00:00Z"), log() {} });
}

test("el listado trae una fila por presentación, cada una con su costo y su margen", async () => {
  const { items, total, productos } = await listado().catalogo({ orden: "costo" });
  assert.deepEqual(items.map((p) => [p.item, p.um, p.factor, p.precio, p.mayor]), [["2582", "UND", 1, 3200, null], ["50", "UND", 1, null, null], ["2582", "P6", 6, 18000, 18900]]);
  assert.deepEqual([total, productos], [3, 2]);
  const [und, , p6] = items;
  assert.equal(und.margen, desglosar({ precio: 3200, costo: 2000, iva: 19, ico: 500 }).margen);
  assert.equal(p6.margen, desglosar({ precio: 18000, costo: 12000, iva: 19, ico: 3000 }).margen);
  assert.deepEqual((await listado().catalogo({ orden: "costo" })).filas, ["2582/UND", "50/UND", "2582/P6"]);
});

test("una copia nueva del servidor usa lo que ya resumió otra, y sin la tabla sigue leyendo", async () => {
  const guardado = new Map();
  let pesadas = 0;
  const pool = (conTabla) => ({ query: async (sql, v = []) => {
    if (/liquidador\.lecturas/.test(sql)) {
      if (!conTabla) throw Object.assign(new Error("no existe"), { code: "42P01" });
      if (/INSERT/.test(sql)) { guardado.set(v[0], { marca: v[1], datos: JSON.parse(v[2]) }); return { rows: [] }; }
      return { rows: guardado.get(v[0])?.marca === v[1] ? [guardado.get(v[0])] : [] };
    }
    if (/resumen_item_mensual|ventas_pdv_detalle|merkahorro_siesa\.compras/.test(sql)) pesadas++;
    return { rows: [] };
  } });
  const siesa = { leerCreados: async () => new Map(), leerModificados: async () => new Map(), leerItems: async () => new Map(), leerActivos: async () => new Set(), leerComprasVivas: async () => new Map() };
  const abrir = async (conTabla) => { pesadas = 0; await crearServicio({ pool: pool(conTabla), siesa, ahora: () => new Date("2026-12-15T15:00:00Z"), log() {} }).catalogo({}); return pesadas; };
  assert.deepEqual([await abrir(true), await abrir(true), await abrir(false)], [4, 0, 4]);
  // Lo que guardó una versión con otras tiendas no sirve, aunque sea del mismo día y la misma carga.
  for (const [clave, g] of guardado) guardado.set(clave, { ...g, marca: g.marca.replace(/ \S+$/, " PV001,00301") });
  assert.equal(await abrir(true), 4);
});

test("la lista cuenta por dónde va, y las compras de SIESA y el maestro se leen una vez para todas las copias", async () => {
  const guardado = new Map();
  let [maestros, deSiesa] = [0, 0];
  const pool = { query: async (sql, v = []) => {
    if (/INSERT INTO liquidador\.lecturas/.test(sql)) { guardado.set(v[0], { marca: v[1], datos: JSON.parse(v[2]) }); return { rows: [] }; }
    if (/liquidador\.lecturas/.test(sql)) return { rows: guardado.get(v[0])?.marca === v[1] ? [guardado.get(v[0])] : [] };
    if (/sync_state/.test(sql)) return { rows: [{ flujo: "maestros", hasta: new Date("2026-12-15T10:00:00Z") }] };
    if (/maestro AS/.test(sql)) maestros++;
    return { rows: [] };
  } };
  const siesa = { leerCreados: async () => new Map(), leerModificados: async () => new Map(), leerItems: async () => new Map(), leerActivos: async () => new Set(), leerComprasVivas: async (avisar) => { deSiesa++; avisar(1000, 4476); avisar(4476, 4476); return new Map(); } };
  const abrir = async () => {
    const avances = [];
    await crearServicio({ pool, siesa, ahora: () => new Date("2026-12-15T15:00:00Z"), log() {} }).catalogo({}, (a) => avances.push(a));
    return avances;
  };
  const primera = await abrir();
  assert.deepEqual(primera.filter((a) => a.paso === "siesa"), [{ paso: "siesa", hechos: 1000, total: 4476 }, { paso: "siesa", hechos: 4476, total: 4476 }, { paso: "siesa", listo: true }]);
  assert.deepEqual(primera.filter((a) => a.listo).map((a) => a.paso).sort(), ["caja", "compras", "costos", "productos", "siesa"]);
  await abrir();
  assert.deepEqual([maestros, deSiesa], [1, 1]);
});

test("lo que no se vende ni se compra no se lista, pero buscándolo aparece, y con todos sus empaques", async () => {
  assert.ok(!(await listado().catalogo({})).items.some((p) => p.item === "99"));
  const { items } = await listado().catalogo({ q: "todo" });
  assert.ok(items.some((p) => p.item === "99"));
  assert.deepEqual(items.filter((p) => p.item === "2582").map((p) => [p.um, p.precio]).sort(), [["P24", 70000], ["P6", 18000], ["UND", 3200]]);
});

const deSiesa = (item, descripcion, o = {}) => ({ item, descripcion, unidad: "UND", codigoTipo: "INEXCCA01", impuesto: "0101", creado: "2026-12-15T09:00", activo: true, ...o });

test("un producto que SIESA ya tiene y la base no sale en la lista, y buscando su código, al instante", async () => {
  const servicio = listado({ fuera: ["70"], deSiesa: [deSiesa("18045", "COMBO AHORRADOR"), deSiesa("70", "N/A"), deSiesa("71", "APAGADO", { activo: false }), deSiesa("18047", "COMBO NUEVO", { recien: true })] });
  const nuevos = (await servicio.catalogo({ cambio: "nuevos" })).items;
  assert.deepEqual(nuevos.map((p) => [p.item, p.negocio, p.iva, p.grupo, p.ultimoCosto, p.objetivo, p.creado]), [["18045", "Carnes", 0, null, 0, 21, "2026-12-15T09:00"]]);
  // Creado después de la última lectura: por nombre todavía no, por código sí.
  // (La base de mentira devuelve lo suyo con cualquier búsqueda: se miran solo los que vinieron de SIESA.)
  const buscados = async (q) => (await servicio.catalogo({ q })).items.filter((p) => p.provisional).map((p) => [p.item, p.creado]);
  assert.deepEqual(await buscados("combo"), [["18045", "2026-12-15T09:00"]]);
  assert.deepEqual(await buscados("18047"), [["18047", "2026-12-15T09:00"]]);
  assert.deepEqual(await buscados("18099"), []);
  // Y se puede abrir y liquidar.
  const ficha = await servicio.ficha("18047");
  assert.deepEqual([ficha.producto.activo, ficha.producto.iva, ficha.politica.margen, ficha.ico.exigido], [true, 0, 21, false]);
  assert.equal((await servicio.precios("18047")).sedes.length, 10);
  assert.deepEqual((await servicio.lote(["18045", "18047"])).productos.map((p) => p.producto.item).sort(), ["18045", "18047"]);
  await assert.rejects(servicio.ficha("71"), /no existe/);
});

test("un nombre cambiado en SIESA se ve y se puede buscar", async () => {
  const servicio = listado({ cambiados: [{ item: "2582", descripcion: "PILSEN RENOVADA" }] });
  assert.ok((await servicio.catalogo({})).items.some((p) => p.descripcion === "PILSEN RENOVADA"));
  assert.equal((await servicio.ficha("2582")).producto.descripcion, "PILSEN RENOVADA");
});

test("un producto recién creado: el IVA sale de su tipo, y lo que no se conoce no se adivina", () => {
  const tipos = { ING19AB04: "INVENTARIO ABARROTES GRAVADO 19%", INEXCFR01: "INVENTARIO FRUVER EXCLUIDO", "SUM-EXC": "SUMINISTROS EXCLUIDOS" };
  const de = (codigoTipo, impuesto) => { const p = productoProvisional(deSiesa("1", "X", { codigoTipo, impuesto }), tipos); return p && [p.negocio, ivaDelTipo(p.tipo), p.exigeIco]; };
  assert.deepEqual([de("ING19AB04", "1901"), de("INEXCFR01", "0100"), de("ING19AB04", "1913")], [["Abarrotes", 19, false], ["Fruver", 0, false], ["Abarrotes", 19, true]]);
  assert.deepEqual([de("ING19AB04", "9999"), de("INXXAB09", "1901")], [["Abarrotes", null, false], ["Abarrotes", null, false]]);
  assert.deepEqual([de("SUM-EXC", "0000"), de("S-NUEVO", "0000")], [null, null]);
  const p = { item: "18045", descripcion: "COMBO AHORRADOR X 500" };
  assert.deepEqual(["45", "018045", "500", "ahorr combo", "5", "queso"].map((q) => cumpleBusqueda(p, q)), [true, true, true, true, true, false]);
});

test("un licor recién creado pide el impuesto al consumo antes de publicar", async () => {
  const servicio = listado({ deSiesa: [deSiesa("190001", "AGUARDIENTE", { codigoTipo: "ING19AB04", impuesto: "1914" })] });
  assert.equal((await servicio.ficha("190001")).ico.exigido, true);
  assert.equal((await servicio.lote(["190001"])).productos[0].ico.exigido, true);
  const linea = { lista: "P01", um: "UND", precio: 50000, ico: 0, precioAnterior: 3200 };
  await assert.rejects(servicio.publicar(leerPublicacion({ id: ID, item: "190001", fechaActivacion: "2026-12-16", regla: {}, lineas: [linea] }, HOY), { userId: "u" }), /impuesto al consumo/);
});

test("la tarea programada exige su clave y no publica nada", async () => {
  const responder = async (clave, enviada) => {
    let salida;
    const response = { set() {}, status(n) { this.codigo = n; return this; }, json(b) { salida = [this.codigo ?? 200, b.ok]; return this; } };
    const siesa = { leerCreados: async () => new Map(), leerModificados: async () => new Map(), leerComprasVivas: async () => new Map(), publicar: () => assert.fail("no debe publicar") };
    await tareaLiquidador({ query: async () => ({ rows: [] }) }, { siesa, clave })({ get: () => enviada }, response);
    return salida;
  };
  assert.deepEqual([await responder("", "Bearer "), await responder(undefined, "Bearer undefined"), await responder("abc", undefined), await responder("abc", "Bearer abd"), await responder("abc", "Bearer abc")],
    [[503, false], [503, false], [401, false], [401, false], [200, true]]);
});

test("con varias tiendas elegidas cuentan solo sus precios", async () => {
  const { items } = await listado().catalogo({ tienda: "P03,P04" });
  assert.deepEqual(items.map((p) => [p.item, p.um, p.precio]), [["2582", "P6", 18900]]);
});

test("con una tienda elegida el costo es el suyo, y si no compró se avisa que es de otra", async () => {
  const porTienda = [{ item: "2582", ...compraDe("PV001", "BAVARIA", "2026-12-10", 2200) }, { item: "2582", ...compraDe("00301", "OTRO", "2026-12-08", 2600) }];
  const con = async (tienda) => { const [p] = (await listado({ porTienda }).catalogo({ tienda, orden: "costo" })).items; return [p.ultimoCosto, p.costoAjeno, p.costos.length]; };
  assert.deepEqual([await con(""), await con("P01"), await con("P03")], [[2000, false, 2], [2200, false, 0], [2600, false, 0]]);
  assert.deepEqual((await listado().catalogo({ tienda: "P01" })).items[0].costoAjeno, true);
  const { productos: [p] } = await listado({ porTienda }).lote(["2582"], "P01");
  assert.deepEqual([p.producto.ultimoCosto, p.costoTiendas, p.precios.sedes.length], [2200, { P01: 2200, P03: 2600 }, 9]);
});

test("se filtra por la fecha del último costo, en la lista y en los contadores", async () => {
  const total = async (dias) => { const r = await listado().catalogo({ dias }); return [r.productos, r.filtros.negocios.length]; };
  // Las dos últimas compras son del 9 de diciembre y hoy es 15.
  assert.deepEqual([await total(7), await total(3), await total("x")], [[2, 1], [0, 0], [2, 1]]);
});

test("el lote llega armado en una sola lectura y el precio exacto se pide aparte, sin que una falla tumbe al resto", async () => {
  const servicio = listado({ exacto: { 50: new Error("SIESA no respondió") } });
  const { productos } = await servicio.lote(["2582"]);
  assert.deepEqual(productos[0].precios.sedes.filter((s) => s.precios.P6).map((s) => [s.lista, s.precios.P6.precio]), [["P01", 18000], ["P03", 18900]]);
  assert.deepEqual([productos[0].ico.compra.porUnidad, productos[0].ico.caja["P01/P6"]], [500, 3000]);
  const exactos = await servicio.exactos(["2582", "50"]);
  assert.equal(exactos[0].precios.sedes[0].precios.P6.precio, 18000);
  assert.match(exactos[1].error, /No se pudo leer/);
});

/* ── Permisos ───────────────────────────────────────────────────────────── */
test("un solo permiso para consultar y publicar; sin él no se ve ni se publica nada", async () => {
  const { pool, siesa, enviados } = montar();
  const accesos = { si: ["/liquidador-precios"], otro: ["/traslados"] };
  const app = express();
  app.use(express.json());
  app.use("/x", requiereModulo(RUTA_LIQUIDADOR, { modo: "enforce", log() {}, resolverAcceso: async (t) => ({ role: "x", rutasPersonales: accesos[t], email: t }) }), rutasLiquidador(pool, { siesa }));
  const servidor = app.listen(0);
  try {
    const pedir = (ruta, token, opciones = {}) => fetch(`http://127.0.0.1:${servidor.address().port}/x${ruta}`, {
      ...opciones, headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) } });
    assert.equal((await pedir("/items/2582")).status, 401);
    assert.equal((await pedir("/items/2582", "otro")).status, 403);
    const ver = await pedir("/items/2582", "si");
    assert.equal(ver.status, 200);
    assert.equal(ver.headers.get("cache-control"), "no-store");
    // La fecha de mañana: una fija vence y la solicitud se rechaza antes de mirar el permiso.
    const manana = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const cuerpo = { method: "POST", body: JSON.stringify(solicitud({ fechaActivacion: manana })) };
    assert.equal((await pedir("/publicaciones", null, cuerpo)).status, 401);
    assert.equal((await pedir("/publicaciones", "otro", cuerpo)).status, 403);
    assert.equal((await pedir("/politicas", "otro", { method: "PUT", body: "{}" })).status, 403);
    assert.equal(enviados.length, 0);
    assert.equal((await pedir("/publicaciones", "si", cuerpo)).status, 200);
    assert.equal(enviados.length, 1);
  } finally {
    servidor.close();
  }
});

test("cada etiqueta trae su unidad de negocio y su grupo, para mandar solo lo de un negocio", async () => {
  const productos = [{ item: "5051", descripcion: "KIWI KILO", grupo: "40-FRUTAS", subgrupo: null, proveedor: null, marca: null, negocio: "Fruver", unidad: "KL", tipo: "INVENTARIO 0%", descodificado: false, costoPromedio: 1, ultimoCosto: 1 }];
  const linea = { lista: "P01", um: "KL", precio: 21000, precioAnterior: 18450 };
  const pool = { query: async (sql) => ({ rows: /GROUP BY fecha_activacion/.test(sql) ? [{ fecha: "2026-12-16" }]
    : /SELECT item, descripcion, lineas/.test(sql) ? [{ item: "5051", descripcion: "KIWI KILO", lineas: [linea] }, { item: "77", descripcion: "SIN MAESTRO", lineas: [linea] }]
      : /FROM maestro/.test(sql) ? productos : [] }) };
  const servicio = crearServicio({ pool, siesa: { leerCreados: async () => new Map(), leerModificados: async () => new Map(), leerItems: async () => new Map(), leerActivos: async () => new Set(), leerComprasVivas: async () => new Map() }, ahora: () => new Date("2026-12-15T15:00:00Z"), log() {} });
  const { tiendas } = await servicio.etiquetas();
  assert.deepEqual(tiendas[0].cambios.map((c) => [c.item, c.negocio, c.grupo]), [["5051", "Fruver", "40-FRUTAS"], ["77", null, null]]);
});
