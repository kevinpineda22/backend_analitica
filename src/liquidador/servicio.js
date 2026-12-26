/* El flujo del liquidador: armar la ficha, publicar y comprobar que quedó. */

import { waitUntil } from "@vercel/functions";
import { desglosar } from "./calculo.js";
import * as bd from "./consultas.js";
import {
  cumpleBusqueda, exigeIco, productoProvisional,
  agrupar, BODEGAS_SOLO_CARNES, bodegasFueraDel, comprasDe, contarOpciones, costoPorTienda, costosDistintos, costoSinCompra, costoVigente, cumpleCambio, cumpleFiltros, ErrorSolicitud, etiquetasPorTienda, hoyEnColombia, ivaDelTipo,
  juntarCompras, leerTiendas, liquidar, ordenar, politicaDe, politicaInicial, precioDeHoy, precioEnTienda, preciosPorUnidad, presentacionesDe, resumirCompra, sedeAparte, SEDES, sedesDel, sedesPosibles, sumarDias, texto, ultimaCompraViva, validarCompra,
} from "./reglas.js";
import { armarPlano, enTandas } from "./siesa.js";

const VIGENCIA_MS = 10 * 60_000;
// Las compras de la base se cargan una vez al día y lo vendido se mira por mes: no hace falta releerlos tan seguido.
const VIGENCIA_LARGA_MS = 60 * 60_000;
/** Lo leído de una carga de la réplica sirve hasta la siguiente; esto es solo un tope. */
const VIGENCIA_CARGA_MIN = 24 * 60;
const CARGA_ASENTADA_MS = 20 * 60_000;
export const POR_PAGINA = 25;
const DIAS_VALIDACION = [1, 3, 7, 15, 30];
/** Filtro del listado: costo de los últimos N días. */
const DIAS_COSTO = [1, 3, 7, 15, 30, 60];
// Más atrás que esto, el precio de la última venta ya no dice qué cobra hoy la caja.
const DIAS_PRECIO_CAJA = 7;
// Hasta cuántos productos se ponen al día con SIESA antes de ordenar. Con más, solo los de la página.
const TOPE_AL_DIA = 400;
const ESPERA_AL_DIA_MS = 12_000;
// Sin ventas en este mes ni en el anterior y sin compras en este plazo, un producto solo sale si se lo busca.
const DIAS_COMPRA_ACTIVA = 60;
/** Los cambios de nombre se buscan en estos días: la réplica se actualiza a diario. */
const DIAS_MODIFICADO = 2;
/** Un código que no está se pregunta a SIESA; la respuesta vale esto, para no repetirla mientras se arma una misma pantalla. */
const VIGENCIA_CODIGO_MS = 15_000;
/** Un producto creado hace menos de esto sale en la lista aunque no se haya movido. */
const DIAS_NUEVO = 60;
// Al buscar pocos productos se traen también sus presentaciones con precio que hace días no se venden.
const TOPE_EMPAQUES = 40;
const DIAS_EMPAQUES = 730;
export const LOTE_POR_PEDIDO = 150;
export const EXACTOS_POR_PEDIDO = 10;
/** Con más filas que estas no se ofrece liquidar la lista completa (igual que en el front). */
const MAXIMO_LOTE = 1500;
const BODEGAS = SEDES.map((s) => s.bodega);
const sinTabla = (error) => error?.code === "42P01" || error?.code === "3F000";
/** ¿Hay que mirar el impuesto al consumo? Si lo trajo una compra, o si es licor o cigarrillo. */
const pagaIco = (producto, compraConIco) => Boolean(compraConIco) || /^(41|17)-/.test(texto(producto.grupo));
const pesos = (n) => `$${Math.round(n).toLocaleString("es-CO")}`;

/** Espera una lectura de SIESA hasta ESPERA_AL_DIA_MS; si no llegó, sigue con `siTarda`. */
async function conTope(lectura, siTarda) {
  let reloj;
  const tope = new Promise((r) => { reloj = setTimeout(() => r(siTarda), ESPERA_AL_DIA_MS); });
  try {
    return await Promise.race([lectura, tope]);
  } finally {
    clearTimeout(reloj);
  }
}

export function crearServicio({ pool, siesa, ahora = () => new Date(), log = console.error }) {
  const hoy = () => hoyEnColombia(ahora());
  const inicioVentas = () => `${sumarDias(`${hoy().slice(0, 7)}-01`, -1).slice(0, 7)}-01`;

  // Lecturas grandes: se guardan un rato. Se guarda la PROMESA: la lista y los filtros
  // las piden a la vez y se hace una sola.
  const memoria = new Map();
  /** Con `de`, la llave guarda uno solo: el último `de` pedido. */
  function recordar(llave, leer, vigencia = VIGENCIA_MS, de) {
    const guardada = memoria.get(llave);
    if (guardada && guardada.de === de && ahora() - guardada.leida <= vigencia) return guardada.valor;
    const propia = { valor: leer(), leida: ahora(), de };
    memoria.set(llave, propia);
    // Si la respuesta sale antes de que esto termine, Vercel no pausa la instancia con la lectura a medias.
    waitUntil(propia.valor.catch(() => { if (memoria.get(llave) === propia) memoria.delete(llave); }));
    return propia.valor;
  }

  /**
   * Lo comprado en los últimos días según SIESA. null = no se pudo leer, o tarda: se sigue con la base, que va
   * atrasada. La lectura no se corta: la próxima vez que se abra la lista ya está.
   */
  const comprasVivas = async (avisar) => {
    if (avisar) {
      oyentes.add(avisar);
      if (avanceVivas) avisar(...avanceVivas);
    }
    try {
      return await conTope(recordar("vivas", () => leerVivas().catch((error) => {
        log("[liquidador] compras en vivo:", error.message);
        return null;
      })), null);
    } finally {
      oyentes.delete(avisar);
    }
  };
  /** Quiénes están mirando el avance de la lectura en curso, y por dónde va: `[leídas, total]`. */
  const oyentes = new Set();
  let avanceVivas = null;
  /** SIESA tarda unos 8 segundos: la lee una copia del servidor y las demás usan esa por VIGENCIA_MS. */
  async function leerVivas() {
    try {
      return new Map(await leerCompartida("compras_vivas", hoy(), async () => [...await siesa.leerComprasVivas((...avance) => {
        avanceVivas = avance;
        for (const avisar of oyentes) avisar(...avance);
      })], VIGENCIA_MS / 60_000));
    } finally {
      avanceVivas = null;
    }
  }
  /** Los creados en los últimos días, con su fecha. null = SIESA no lo dijo: se usa «nunca vendido ni comprado». */
  const creados = () => conTope(recordar("creados", () => siesa.leerCreados(sumarDias(hoy(), -DIAS_NUEVO), hoy()).catch((error) => {
    log("[liquidador] productos creados:", error.message);
    return null;
  })), null);
  /** Lo que otra copia del servidor guardó con esa `marca` o, si no hay, lo lee y lo guarda para las demás. */
  async function leerCompartida(clave, marca, leer, minutos) {
    const avisar = (error) => { if (!sinTabla(error)) log("[liquidador] lectura compartida:", error.message); return null; };
    const guardada = await bd.consultarLectura(pool, clave, marca, minutos).catch(avisar);
    if (guardada) return guardada;
    const datos = await leer();
    // Sin esperar a que se guarde: con la conexión ocupada, eso tarda más que la lectura.
    waitUntil(bd.guardarLectura(pool, clave, marca, datos).catch(avisar));
    return datos;
  }
  /**
   * Las consultas pesadas, de a una. Hay una sola conexión: pedidas todas juntas, la última esperaba turno
   * más de 55 s, se vencía y la lista fallaba (2026-12-22).
   */
  let turno = Promise.resolve();
  const enFila = (leer) => {
    const lectura = turno.then(leer);
    turno = lectura.catch(() => {});
    return lectura;
  };
  /** Los que cambiaron en SIESA hace poco: de acá sale el nombre nuevo antes de que llegue a la réplica. */
  const modificados = () => conTope(recordar("modificados", () => siesa.leerModificados(sumarDias(hoy(), -DIAS_MODIFICADO), hoy()).catch((error) => {
    log("[liquidador] productos modificados:", error.message);
    return new Map();
  })), new Map());
  const cargas = () => recordar("carga", () => bd.consultarCargas(pool));
  const cargaCompras = async () => (await cargas()).compras ?? null;
  /** Identifica una carga de la réplica. Lo leído mientras todavía se estaba cargando no se reusa después: puede estar a medias. */
  const marcaDe = (carga) => (carga ? `${carga.toISOString()} ${ahora() - carga > CARGA_ASENTADA_MS ? "completa" : "en curso"}` : hoy());
  /** Una lectura pesada de la réplica: de la memoria, de la tabla que comparten las copias del servidor, o de cero. */
  const compartida = (clave, leer, marcaPropia) => recordar(clave, async () => {
    // También las tiendas: lo guardado con otra lista de tiendas no las trae a todas (Villahermosa en Carnes salió vacía, 2026-12-18).
    const marca = `${await marcaPropia()} ${BODEGAS.join(",")}`;
    return leerCompartida(clave, marca, () => enFila(leer), VIGENCIA_CARGA_MIN);
  }, VIGENCIA_LARGA_MS);
  // Las compras se cargan una vez al día: se releen cuando llega otra carga, no por reloj (son dos consultas de 15 s, 2026-12-22).
  const marcaCompras = async () => marcaDe((await cargas()).compras);
  const marcaVentas = async () => `${inicioVentas()} ${(await cargas()).ventas_pdv_dia?.toISOString() ?? hoy()}`;
  const comprasGuardadas = () => recordar("compras", async () => {
    const porItem = new Map();
    for (const { item, ...c } of await compartida("ultimas_compras_por_negocio", () => bd.consultarUltimasCompras(pool, BODEGAS_SOLO_CARNES), marcaCompras)) {
      porItem.set(item, [...(porItem.get(item) ?? []), resumirCompra(c)]);
    }
    return porItem;
  }, VIGENCIA_LARGA_MS);
  /** `Map(item → compras recientes)`, con su bodega y su proveedor. */
  const comprasPorTienda = () => recordar("compras_tienda", async () => {
    const { proveedores, filas } = await compartida("compras_por_tienda", () => bd.consultarComprasPorTienda(pool, sumarDias(hoy(), -DIAS_COMPRA_ACTIVA)), marcaCompras);
    return agrupar(filas.map(([item, bodega, proveedor, fecha, documento, costo, ico]) => ({ item, bodega, proveedor: proveedores[proveedor], fecha, documento, costo, ico })), (c) => c.item);
  }, VIGENCIA_LARGA_MS);
  /**
   * El costo con que se liquida. Con `sedes` elegidas, el de la última compra que llegó a ellas; si no compraron en
   * los últimos meses, el general, con `costoAjeno` para que la pantalla lo diga.
   */
  function costoSegun(general, recientes, negocio, sedes) {
    if (!sedes) return { ...general, costoAjeno: false };
    const suyas = comprasDe(recientes, negocio, sedes);
    return suyas.length ? { ...costoVigente({}, suyas), costoAjeno: false } : { ...general, costoAjeno: general.ultimaCompra !== null };
  }
  /** Las tiendas pedidas, o null si no se eligió ninguna: ahí el costo es el de la última compra de todas. */
  const tiendasDe = (tienda) => (texto(tienda) ? leerTiendas(tienda) : null);
  const ventasCaja = () => recordar("precios", async () => agrupar(
    await compartida("precios_caja", () => bd.consultarPreciosCaja(pool, BODEGAS, sumarDias(hoy(), -DIAS_PRECIO_CAJA)), marcaVentas), (v) => v.item), VIGENCIA_LARGA_MS);
  /** `Map(item → bodegas que lo vendieron)` en este mes y el anterior. */
  const vendidos = () => recordar("vendidos", async () => new Map(
    (await compartida("vendidos_por_tienda", () => bd.consultarVendidos(pool, BODEGAS, inicioVentas()), marcaVentas)).map((v) => [v.item, v.bodegas])), VIGENCIA_LARGA_MS);

  /** Lo leído de SIESA por producto, que vale VIGENCIA_MS: precios activados en los últimos días, y los de sus empaques. */
  const [cambios, empaques] = [new Map(), new Map()];
  const vigentes = (guardados, item) => {
    const leido = guardados.get(item);
    return leido && ahora() - leido.leida <= VIGENCIA_MS ? leido.filas : null;
  };
  /** Presentaciones de cada producto con su factor. Casi nunca cambian: valen mientras viva el proceso. */
  const unidades = new Map();
  async function traerUnidades(items) {
    const faltan = items.filter((item) => !unidades.has(item));
    if (faltan.length) for (const [item, leidas] of await siesa.leerUnidadesDe(faltan)) unidades.set(item, leidas);
  }

  function cambiosDe(p) {
    const propios = vigentes(cambios, p.item);
    // Los empaques viejos solo cuentan donde el producto se vende: las demás listas tienen precios olvidados.
    const viejos = (vigentes(empaques, p.item) ?? []).filter((f) => !p.ventas.length || p.ventas.some((v) => v.bodega === SEDES.find((s) => s.lista === f.lista)?.bodega));
    return propios || viejos.length ? [...(propios ?? []), ...viejos] : null;
  }

  /** Una presentación del producto con su precio de hoy y lo que ese precio deja. */
  function conPrecio(p, { um, factor }, sedes) {
    const precio = precioDeHoy({ ventas: p.ventas, cambios: cambiosDe(p), um, sedes: sedesDel(p.negocio, sedes), dia: hoy() });
    const dia = p.publicados[um];
    return {
      ...p, um, factor, ...precio, alDia: vigentes(cambios, p.item) !== null,
      // Se publicó un precio después de la última compra: ya se atendió.
      liquidado: dia && dia >= (p.ultimaCompra ?? dia) ? dia : null,
      // Sin compras propias el costo es el del maestro, que no es confiable: se muestra, pero no se saca margen de él.
      ...liquidar({ iva: p.iva, ico: p.ico * factor, ultimoCosto: p.ultimaCompra && p.ultimoCosto && p.ultimoCosto * factor, precio: precio.precio }, p.politica),
    };
  }

  /** Una fila por presentación: el P6 y la unidad son dos precios distintos. */
  function enFilas(productos, sedes) {
    return productos.flatMap((p) => {
      const factores = new Map((unidades.get(p.item) ?? []).map((u) => [u.um, u.factor]));
      const vistas = presentacionesDe({ ventas: p.ventas, cambios: cambiosDe(p), unidad: p.unidad, factores, sedes: sedesDel(p.negocio, sedes), dia: hoy() });
      return vistas.map((v) => conPrecio({ ...p, varias: vistas.length > 1 }, v, sedes));
    });
  }

  /** Trae de SIESA los precios recientes. Si SIESA falla o tarda, quedan los de la última venta: la lista sale igual. */
  async function ponerAlDia(productos) {
    const faltan = [...new Map(productos.filter((p) => !vigentes(cambios, p.item)).map((p) => [p.item, p])).values()];
    if (!faltan.length) return;
    const lectura = siesa.leerCambios(faltan.map((p) => p.item), sumarDias(hoy(), -DIAS_PRECIO_CAJA)).then(async (leidos) => {
      // Una presentación que la caja todavía no vendió: falta saber cuántas unidades trae.
      await traerUnidades(faltan.filter((p) => leidos.get(p.item).some((f) => f.um !== p.unidad && !p.ventas.some((v) => v.um === f.um))).map((p) => p.item));
      for (const [item, filas] of leidos) cambios.set(item, { filas, leida: ahora() });
    }).catch((error) => log("[liquidador] precios en vivo:", error.message));
    await conTope(lectura);
  }

  /** Precios de los empaques aunque hace días no se vendan. Es un extra de la búsqueda: si falla, la lista sale igual. */
  async function traerEmpaques(productos) {
    try {
      await traerUnidades(productos.map((p) => p.item));
      const conEmpaque = productos.map((p) => p.item).filter((item) => unidades.get(item).some((u) => u.factor !== 1) && !vigentes(empaques, item));
      if (!conEmpaque.length) return;
      for (const [item, filas] of await siesa.leerCambios(conEmpaque, sumarDias(hoy(), -DIAS_EMPAQUES), { soloEmpaques: true })) empaques.set(item, { filas, leida: ahora() });
    } catch (error) {
      log("[liquidador] empaques:", error.message);
    }
  }

  /** Hasta cuándo están al día los costos que se muestran. */
  async function costosAlDia() {
    const [vivas, hasta] = await Promise.all([comprasVivas(), cargaCompras()]);
    return { enVivo: vivas !== null, hasta };
  }

  /** Leer el maestro tarda de 1 a 11 segundos según lo que Postgres tenga en memoria: se relee solo si la réplica lo actualizó. */
  const maestroCompleto = () => recordar("maestro", async () => {
    const { maestros } = await cargas();
    // El «v2» se cambia si cambian los campos de la consulta: lo guardado por la versión anterior no los trae.
    return leerCompartida("maestro", `v2 ${marcaDe(maestros)}`, () => enFila(() => bd.consultarMaestro(pool)), maestros ? VIGENCIA_CARGA_MIN : VIGENCIA_MS / 60_000);
  });

  /** El maestro sin búsqueda se filtra en memoria: releer 13.800 filas por cada orden o filtro tardaba varios segundos. */
  async function productosDe(pedido) {
    if (texto(pedido.q)) return buscar(pedido);
    const { productos: maestro } = await maestroCompleto();
    if (!pedido.items) return [...maestro, ...await provisionales()].filter((p) => cumpleFiltros(p, pedido));
    const pedidos = maestro.filter((p) => pedido.items.includes(p.item));
    // Los descodificados no están en esa lista, pero se los puede haber buscado por nombre.
    const faltan = pedido.items.filter((item) => !pedidos.some((p) => p.item === item));
    if (!faltan.length) return pedidos;
    const enBase = await bd.consultarCatalogo(pool, { items: faltan });
    const sinBase = faltan.filter((item) => !enBase.some((p) => p.item === item));
    return [...pedidos, ...enBase, ...(await Promise.all(sinBase.map(traerDeSiesa))).filter(Boolean)];
  }

  /**
   * Los creados en SIESA que la réplica todavía no trae. Los que sí trae pero no se liquidan (inactivos, «N/A») no cuentan.
   * Si SIESA no responde, la lista sale sin ellos.
   */
  const provisionales = () => conTope(recordar("provisionales", async () => {
    try {
      const [deSiesa, { productos, fuera, tipos }] = await Promise.all([creados(), maestroCompleto()]);
      const estan = new Set([...productos.map((p) => p.item), ...fuera]);
      const faltan = [...(deSiesa ?? new Map()).values()].filter((p) => !estan.has(p.item));
      if (!faltan.length) return [];
      const activos = await siesa.leerActivos(faltan.map((p) => p.item));
      return faltan.filter((p) => activos.has(p.item)).map((p) => productoProvisional(p, tipos)).filter(Boolean);
    } catch (error) {
      log("[liquidador] productos recién creados:", error.message);
      return [];
    }
  }), []);

  /** Un producto preguntado a SIESA en el momento, o null si no existe, está inactivo o la réplica ya lo tiene. */
  const traerDeSiesa = async (item) => {
    const { productos, fuera, tipos } = await maestroCompleto();
    if (fuera.includes(item) || productos.some((p) => p.item === item)) return null;
    const leido = await conTope(recordar("codigo", () => leerCodigo(item), VIGENCIA_CODIGO_MS, item), null);
    return leido?.activo ? productoProvisional(leido, tipos) : null;
  };
  const leerCodigo = async (item) => {
    try {
      return (await siesa.leerItems([item])).get(item) ?? null;
    } catch (error) {
      log("[liquidador] código en SIESA:", item, error.message);
      return null;
    }
  };

  /** Lo que coincide en la base, más lo que SIESA ya tiene y la base no: un producto recién creado o con el nombre recién cambiado. */
  async function buscar(pedido) {
    const [enBase, { productos }, recientes, cambiados] = await Promise.all([bd.consultarCatalogo(pool, pedido), maestroCompleto(), provisionales(), modificados()]);
    const estan = new Set(enBase.map((p) => p.item));
    const sirve = (p) => !estan.has(p.item) && cumpleFiltros(p, pedido);
    const extra = [...recientes.filter((p) => sirve(p) && cumpleBusqueda(p, pedido.q)),
      ...productos.filter((p) => cambiados.has(p.item) && sirve(p) && cumpleBusqueda(cambiados.get(p.item), pedido.q))];
    const codigo = /^\d{4,7}$/.test(texto(pedido.q)) ? String(Number(pedido.q)) : null;
    if (codigo && !estan.has(codigo) && !extra.some((p) => p.item === codigo)) {
      const creado = await traerDeSiesa(codigo);
      if (creado && sirve(creado)) extra.push(creado);
    }
    return [...enBase, ...extra];
  }

  /**
   * Productos del maestro con su costo, sus ventas y la regla de su grupo. `avisar({ paso, hechos, total, listo })`
   * cuenta por dónde va la lectura: la primera del rato tarda, y sin eso la gente recarga la página.
   */
  async function armar(pedido, avisar = () => {}) {
    const paso = async (nombre, lectura, contar) => {
      const leido = await lectura;
      avisar({ paso: nombre, listo: true, ...(contar && { hechos: contar(leido) }) });
      return leido;
    };
    // Va primero: si hay que leer SIESA, que corra mientras se consulta la base (que atiende de a una consulta).
    const enSiesa = paso("siesa", comprasVivas((hechos, total) => avisar({ paso: "siesa", hechos, total })));
    const caja = Promise.all([ventasCaja(), texto(pedido.q) || pedido.items ? null : vendidos()]);
    const [cambiados, filas, recientesCreados, compras, porTienda, vivas, [ventas], politicas, liquidados] = await Promise.all([modificados(),
      paso("productos", productosDe(pedido), (leidos) => leidos.length), creados(), paso("costos", comprasGuardadas()), paso("compras", comprasPorTienda()),
      enSiesa, paso("caja", caja), bd.consultarPoliticas(pool), bd.consultarLiquidados(pool)]);
    const dias = agrupar(liquidados, (l) => l.item);
    const sedes = tiendasDe(pedido.tienda);
    return filas.map(({ tipo, costoPromedio, ultimoCosto, ...p }) => {
      const recientes = juntarCompras(porTienda.get(p.item), vivas?.get(p.item));
      const general = costoSinCompra(costoVigente({ costoPromedio, ultimoCosto }, compras.get(p.item) ?? [], ultimaCompraViva(vivas?.get(p.item), p.negocio)));
      return {
        ...p, descripcion: cambiados.get(p.item)?.descripcion || p.descripcion,
        nuevo: p.provisional || (recientesCreados ? recientesCreados.has(p.item) : p.nuevo), creado: recientesCreados?.get(p.item)?.creado ?? p.creado ?? null, exigeIco: p.exigeIco ?? exigeIco(recientesCreados?.get(p.item)),
        iva: ivaDelTipo(tipo), recientes, costoGeneral: general.ultimoCosto, ...costoSegun(general, recientes, p.negocio, sedes),
        ventas: ventas.get(p.item) ?? [], politica: politicaDe(politicas, p.grupo, p.negocio),
        publicados: Object.fromEntries((dias.get(p.item) ?? []).map((l) => [l.um, l.dia])),
      };
    });
  }

  /** Solo lo que se vende en esas tiendas (las de su negocio) o, si son todas, también lo que se compró hace poco. */
  async function enMovimiento(productos, sedes, todas) {
    const ventas = await vendidos();
    const desde = sumarDias(hoy(), -DIAS_COMPRA_ACTIVA);
    return productos.filter((p) => {
      const suyas = sedesDel(p.negocio, sedes);
      return [...(ventas.get(p.item) ?? []), ...p.ventas.map((v) => v.bodega)].some((b) => suyas.some((s) => s.bodega === b))
        || (todas && p.ultimaCompra >= desde) || (p.nuevo && suyas.length > 0);
    });
  }

  /** Las filas que cumplen lo pedido. Con `alDia` se miran antes los precios en SIESA: de ellos dependen el margen y el orden. */
  async function elegir(pedido, { alDia = false, avisar } = {}) {
    const sedes = leerTiendas(pedido.tienda);
    const buscando = Boolean(texto(pedido.q));
    const porMargen = texto(pedido.cambio) === "margen";
    let productos = await armar(pedido, avisar);
    // Quien busca un producto por nombre lo encuentra aunque no se esté vendiendo.
    if (!buscando) productos = await enMovimiento(productos, sedes, !texto(pedido.tienda));
    if (!porMargen) productos = productos.filter((p) => cumpleCambio(p, pedido.cambio));
    if (DIAS_COSTO.includes(Number(pedido.dias))) {
      const desde = sumarDias(hoy(), 1 - Number(pedido.dias));
      productos = productos.filter((p) => p.ultimaCompra >= desde);
    }
    if (alDia && productos.length <= TOPE_AL_DIA) {
      await Promise.all([ponerAlDia(productos), buscando && productos.length <= TOPE_EMPAQUES && traerEmpaques(productos)]);
    }
    const filas = enFilas(productos, sedes);
    return porMargen ? filas.filter((p) => cumpleCambio(p, "margen")) : filas;
  }

  async function exigirItem(item, sedes = null) {
    const [enBase, cambiados] = await Promise.all([bd.consultarItem(pool, item), modificados()]);
    const producto = enBase ? { ...enBase, descripcion: cambiados.get(enBase.item)?.descripcion || enBase.descripcion } : await traerDeSiesa(item);
    if (!producto) throw new ErrorSolicitud("El producto no existe en el maestro de SIESA.", 404);
    const [filas, porTienda, vivas] = await Promise.all([bd.consultarCompras(pool, producto.item, bodegasFueraDel(producto.negocio)), comprasPorTienda(), comprasVivas()]);
    const compras = filas.map(resumirCompra);
    const recientes = juntarCompras(porTienda.get(producto.item), vivas?.get(producto.item));
    const { compra, ...general } = costoSinCompra(costoVigente(producto, compras, ultimaCompraViva(vivas?.get(producto.item), producto.negocio)));
    const { compra: _compra, ico: _ico, ...costo } = costoSegun(general, recientes, producto.negocio, sedes);
    // Mirando solo la tienda que va aparte, las compras que se muestran son las suyas.
    const aparte = sedeAparte(producto.negocio, sedes);
    const propias = aparte ? (await bd.consultarCompras(pool, producto.item, [], aparte.bodega)).map(resumirCompra) : [];
    return {
      costoTiendas: costoPorTienda(recientes, producto.negocio), costoGeneral: general.ultimoCosto,
      costos: costosDistintos(comprasDe(recientes, producto.negocio, sedes)),
      producto: { ...producto, ...costo, iva: ivaDelTipo(producto.tipo) },
      // La compra de hoy que todavía no está en la base va primera en la lista.
      compras: propias.length ? propias : compra && compra !== compras[0] ? [compra, ...compras] : compras,
    };
  }

  /**
   * ICO del producto. La compra dice cuánto vale HOY el impuesto; la caja, cuánto
   * se está cobrando. Pueden no coincidir: justamente se corrige al liquidar.
   */
  async function leerIco(producto, compras) {
    const conIco = compras.find((c) => c.ico > 0);
    // Uno nuevo sin compras no dice cuánto paga, pero SIESA sí dice que paga: hay que escribirlo, o se pierde con el precio.
    const exigido = !conIco && (producto.exigeIco ?? exigeIco((await creados())?.get(producto.item)));
    const ico = { compra: conIco ? { porUnidad: conIco.ico, fecha: conIco.fecha } : null, caja: {}, cajaLeida: true, exigido };
    if (!pagaIco(producto, conIco)) return ico;
    try {
      for (const f of await bd.consultarIcoCaja(pool, producto.item)) ico.caja[`${f.lista}/${f.um}`] = f.ico;
    } catch (error) {
      log("[liquidador] ICO de caja:", error.message);
      ico.cajaLeida = false;
    }
    return ico;
  }

  async function filtros(pedido) {
    const filas = await elegir({ cambio: pedido.cambio, tienda: pedido.tienda, dias: pedido.dias });
    return contarOpciones([...new Map(filas.map((p) => [p.item, p])).values()], pedido);
  }

  const listar = async (pedido, avisar) => ordenar(await elegir(pedido, { alDia: true, avisar }), pedido.orden, pedido.q);

  async function catalogo(pedido, avisar) {
    const elegidas = tiendasDe(pedido.tienda);
    const [filas, costos, opciones] = await Promise.all([listar(pedido, avisar), costosAlDia(), filtros(pedido)]);
    const pagina = Math.min(Math.max(Math.trunc(Number(pedido.pagina)) || 1, 1), 1000);
    let enPagina = filas.slice((pagina - 1) * POR_PAGINA, pagina * POR_PAGINA);
    if (enPagina.some((p) => !p.alDia)) {
      await ponerAlDia(enPagina);
      const sedes = leerTiendas(pedido.tienda);
      enPagina = ordenar(enPagina.map((p) => conPrecio(p, p, sedes)), pedido.orden, pedido.q);
    }
    return {
      items: enPagina.map(({ compra: _compra, ventas: _ventas, politica: _politica, publicados: _publicados, recientes, ...p }) => ({ ...p, costos: costosDistintos(comprasDe(recientes, p.negocio, elegidas)) })),
      preciosAlDia: enPagina.every((p) => p.alDia),
      // Se pagina por fila; `productos` cuenta cada producto una vez, aunque tenga varias presentaciones.
      costos, total: filas.length, productos: new Set(filas.map((p) => p.item)).size, hayMas: filas.length > pagina * POR_PAGINA, pagina,
      // Todo en una respuesta: un pedido aparte puede caer en otra copia del servidor, que arranca de cero.
      filtros: opciones,
      // La lista completa ("123/P6"), para liquidarla entera.
      filas: filas.length <= MAXIMO_LOTE ? filas.map((p) => `${p.item}/${p.um}`) : null,
    };
  }

  /**
   * Todo lo necesario para proponer precios de muchos productos, en la misma forma que la ficha. Los precios
   * por tienda son los de la lista (última venta y cambios recientes), no la lectura completa de SIESA:
   * antes de publicar se piden con `exactos`. `tienda` son las tiendas cuyo costo se está mirando; los precios van de todas.
   */
  async function lote(items, tienda) {
    const elegidas = tiendasDe(tienda);
    const [productos, compras] = await Promise.all([armar({ items, tienda }), comprasGuardadas()]);
    await Promise.all([ponerAlDia(productos), traerUnidades(items)]);
    const dia = hoy();
    return {
      hoy: dia, historialListo: true, envioActivo: siesa.envioActivo(),
      productos: productos.map((p) => {
        const recientes = cambiosDe(p);
        const suyas = sedesPosibles(p.negocio);
        const conIco = (compras.get(p.item) ?? []).find((c) => c.ico > 0);
        const caja = !pagaIco(p, conIco) ? {} : Object.fromEntries(p.ventas.flatMap((v) => {
          const sede = suyas.find((s) => s.bodega === v.bodega);
          return sede ? [[`${sede.lista}/${v.um}`, v.ico]] : [];
        }));
        return {
          producto: {
            item: p.item, descripcion: p.descripcion, grupo: p.grupo, negocio: p.negocio, unidad: p.unidad, activo: true, descodificado: p.descodificado, nuevo: p.nuevo, provisional: p.provisional, iva: p.iva,
            ultimoCosto: p.ultimoCosto, ultimaCompra: p.ultimaCompra, costoAnterior: p.costoAnterior, compraAnterior: p.compraAnterior, costoAjeno: p.costoAjeno,
          },
          costos: costosDistintos(comprasDe(p.recientes, p.negocio, elegidas)), costoTiendas: costoPorTienda(p.recientes, p.negocio), costoGeneral: p.costoGeneral,
          ico: { compra: conIco ? { porUnidad: conIco.ico, fecha: conIco.fecha } : null, caja, cajaLeida: true, exigido: !conIco && p.exigeIco },
          politica: p.politica,
          precios: {
            unidades: unidades.get(p.item),
            sedes: suyas.map((s) => ({
              lista: s.lista, nombre: s.nombre, carniceria: s.carniceria, aparte: s.aparte,
              precios: Object.fromEntries(unidades.get(p.item).flatMap(({ um }) => {
                const precio = precioEnTienda({ ventas: p.ventas, cambios: recientes, um, dia }, s);
                return precio ? [[um, precio]] : [];
              })),
            })),
          },
        };
      }),
    };
  }

  /** El precio de cada tienda leído completo de SIESA, para varios productos. El que falla trae su error. */
  async function exactos(items) {
    await traerUnidades(items);
    return enTandas(items, 5, async (item) => {
      try {
        return { item, precios: await precios(item, { conCosto: false }) };
      } catch (error) {
        log("[liquidador] precio exacto:", item, error.message);
        return { item, error: "No se pudo leer su precio en SIESA." };
      }
    });
  }

  /** La última compra de cada producto, frente al precio que hoy cobra la caja. */
  async function validarCompras(pedido) {
    const dias = DIAS_VALIDACION.includes(Number(pedido.dias)) ? Number(pedido.dias) : 7;
    const desde = sumarDias(hoy(), 1 - dias);
    const sedes = leerTiendas(pedido.tienda);
    const [productos, costos] = await Promise.all([armar({ tienda: pedido.tienda }), costosAlDia()]);
    const peorPrimero = (a, b) => (a.margen == null) - (b.margen == null) || a.margen - b.margen;
    const comprados = productos.filter((p) => p.ultimaCompra >= desde);
    // Al día van los de peor margen: son los que se van a revisar.
    const urgentes = [...new Map(enFilas(comprados, sedes).sort(peorPrimero).map((p) => [p.item, p])).values()].slice(0, TOPE_AL_DIA);
    await ponerAlDia(urgentes);
    return { dias, costos, preciosAlDia: urgentes.every((p) => vigentes(cambios, p.item)), compras: enFilas(comprados, sedes).sort(peorPrimero).map(({ compra, ...p }) => ({
      item: p.item, um: p.um, factor: p.factor, varias: p.varias, descripcion: p.descripcion, grupo: p.grupo, negocio: p.negocio, liquidado: p.liquidado,
      costoAnterior: p.costoAnterior && p.costoAnterior * p.factor, fecha: compra.fecha, documento: compra.documento, proveedor: compra.proveedor ?? null,
      costo: p.ultimoCosto * p.factor, iva: p.iva, ico: p.ico * p.factor, minimo: p.minimo,
      precio: p.precio, fechaVenta: p.fechaPrecio, margen: p.margen, contribucion: p.contribucion, estado: validarCompra(p),
    })) };
  }

  async function ficha(item, tienda) {
    const { producto, compras, costos, costoTiendas, costoGeneral } = await exigirItem(item, tiendasDe(tienda));
    let politica = null;
    let listo = true;
    try {
      politica = producto.grupo ? await bd.consultarPolitica(pool, producto.grupo) : null;
    } catch (error) {
      if (!sinTabla(error)) throw error;
      listo = false;
    }
    return {
      producto,
      compras: compras.slice(0, 6), costos, costoTiendas, costoGeneral,
      ico: await leerIco(producto, compras),
      // `merma` en 0: Compras no la usa. Va porque la versión anterior de la pantalla todavía la lee.
      politica: politica ? { ...politica, merma: 0, guardada: true } : { ...politicaInicial(producto.grupo, producto.negocio), merma: 0, guardada: false },
      hoy: hoy(),
      // Sin las tablas propias se puede simular, pero no publicar.
      historialListo: listo,
      envioActivo: siesa.envioActivo(),
    };
  }

  /** El negocio de un producto, del maestro en memoria (o de la base, si es un descodificado). */
  async function negocioDe(item) {
    return (await productosDe({ items: [item] }))[0]?.negocio ?? null;
  }

  /** Precio de cada tienda y presentación, y costo por bodega, en vivo desde SIESA. Solo las tiendas de su negocio. */
  async function precios(item, { sedes: pedidas = SEDES, conCosto = true, negocio } = {}) {
    const sedes = sedesPosibles(negocio === undefined ? await negocioDe(item) : negocio, pedidas);
    const dia = hoy();
    const propias = conCosto ? await siesa.leerUnidades(item) : unidades.get(item);
    if (!propias.length) throw new ErrorSolicitud("SIESA no tiene presentaciones para este producto.", 404);
    const nombres = propias.map((u) => u.um);
    const [porLista, bodegas] = await Promise.all([
      siesa.leerPrecios(item, sedes.map((s) => s.lista), { hoy: dia, unidades: nombres }),
      // El costo por bodega es informativo: si falla, no tumba los precios.
      conCosto ? siesa.leerCostosBodega(item).catch((error) => { log("[liquidador] costo por bodega:", error.message); return null; }) : null,
    ]);
    return {
      hoy: dia,
      unidades: propias,
      costosLeidos: bodegas !== null,
      sedes: sedes.map((s) => ({
        ...s,
        existencia: bodegas?.[s.bodega]?.existencia ?? null,
        costo: bodegas?.[s.bodega]?.costo ?? null,
        precios: preciosPorUnidad(porLista[s.lista], dia),
      })),
    };
  }

  /** Relee SIESA y dice qué renglones NO quedaron como se mandaron. */
  async function comprobar({ item, fechaActivacion, lineas }) {
    const listas = [...new Set(lineas.map((l) => l.lista))];
    const filas = await siesa.leerPrecios(item, listas, { hoy: hoy() });
    return lineas.filter((l) => !filas[l.lista].some((f) => f.um === l.um && f.desde === fechaActivacion && Math.abs(f.precio - l.precio) < 0.01));
  }

  /** El precio ya está en SIESA; falta saber si el impuesto quedó como se envió. */
  async function comprobarIco({ item, fechaActivacion, lineas }) {
    const conIco = lineas.filter((l) => l.ico > 0);
    if (!conIco.length) return { estado: "confirmada", detalle: null };
    const llave = (l) => `${l.lista}/${l.um}`;
    let icos;
    try {
      icos = await siesa.leerIcoLista(item, fechaActivacion, conIco.map(llave));
    } catch (error) {
      log("[liquidador] relectura del ICO:", error.message);
      return { estado: "sin_confirmar", detalle: "Los precios quedaron en SIESA, pero no se pudo releer el ICO." };
    }
    const distintos = conIco.filter((l) => llave(l) in icos && !(Math.abs((icos[llave(l)] ?? 0) - l.ico) < 0.01));
    if (distintos.length) {
      const detalle = distintos.map((l) => `${l.lista} ${l.um} (se envió ${pesos(l.ico)} y SIESA tiene ${pesos(icos[llave(l)] ?? 0)})`).join(", ");
      return { estado: "sin_confirmar", detalle: `Los precios quedaron en SIESA, pero el ICO no coincide en: ${detalle}.` };
    }
    const sinLeer = conIco.filter((l) => !(llave(l) in icos));
    if (sinLeer.length) return { estado: "sin_confirmar", detalle: `Los precios quedaron en SIESA, pero no se encontró el ICO de: ${sinLeer.map((l) => `${l.lista} ${l.um}`).join(", ")}.` };
    return { estado: "confirmada", detalle: "Precios e ICO comprobados en SIESA." };
  }

  async function resolverLectura(publicacion) {
    try {
      const faltan = await comprobar(publicacion);
      if (!faltan.length) return comprobarIco(publicacion);
      return { estado: "sin_confirmar", detalle: `SIESA no muestra el precio nuevo en: ${faltan.map((l) => `${l.lista} ${l.um}`).join(", ")}.` };
    } catch (error) {
      log("[liquidador] relectura:", error.message);
      return { estado: "sin_confirmar", detalle: "No se pudo releer SIESA para comprobar los precios." };
    }
  }

  async function publicar(solicitud, usuario) {
    // El mismo id = doble clic o reintento del navegador: se devuelve la que ya
    // existe. Va primero porque el precio nuevo ya puede estar rigiendo.
    const previa = await bd.consultarPublicacion(pool, solicitud.id).catch((error) => {
      throw sinTabla(error) ? new ErrorSolicitud("Falta instalar el historial del liquidador. No se envió nada a SIESA.", 503) : error;
    });
    if (previa) return previa;

    const { producto, compras, costoTiendas } = await exigirItem(solicitud.item);
    for (const leidos of [cambios, empaques]) leidos.delete(producto.item); // Al volver a la lista se lee otra vez su precio.
    if (!producto.activo) throw new ErrorSolicitud("El producto está inactivo en SIESA.");
    if (producto.iva == null) throw new ErrorSolicitud("SIESA no indica el IVA de este producto. Corrija el tipo de inventario antes de publicar.");
    const costo = producto.ultimoCosto;

    const ico = await leerIco(producto, compras);
    const tieneIco = ico.exigido || ico.compra || Object.values(ico.caja).some((v) => v > 0);
    const pedidas = SEDES.filter((s) => solicitud.lineas.some((l) => l.lista === s.lista));
    const suyas = sedesPosibles(producto.negocio, pedidas);
    const ajenas = pedidas.filter((s) => !suyas.some((x) => x.lista === s.lista)).map((s) => s.nombre);
    // La que va aparte compra y cobra distinto: en el mismo envío que las demás es casi seguro un descuido.
    const mezclada = pedidas.length > 1 && suyas.find((s) => s.aparte);
    if (mezclada) throw new ErrorSolicitud(`${mezclada.nombre} se liquida aparte en ${producto.negocio}: elíjala sola para publicarle precios.`);
    if (ajenas.length) throw new ErrorSolicitud(`${ajenas.join(", ")} no liquida productos de ${producto.negocio ?? "este negocio"}.`);
    const actual = await precios(producto.item, { sedes: pedidas, negocio: producto.negocio });
    const factores = new Map(actual.unidades.map((u) => [u.um, u.factor]));

    const cambiaron = [];
    const bajoCosto = [];
    const lineas = solicitud.lineas.map((l) => {
      const llave = `${l.lista} ${l.um}`;
      const factor = factores.get(l.um);
      if (!factor) throw new ErrorSolicitud(`La presentación ${l.um} no existe para este producto en SIESA.`);
      if (tieneIco && !(l.ico > 0)) throw new ErrorSolicitud(`El producto paga impuesto al consumo y falta el valor en ${llave}. Sin él, el ICO se pierde con el precio nuevo.`);
      const vigente = actual.sedes.find((s) => s.lista === l.lista).precios[l.um]?.precio ?? null;
      if (vigente !== l.precioAnterior) cambiaron.push(llave);
      // Cada tienda contra su propio costo: el precio pudo pensarse con el de otra.
      const suyo = costoTiendas[l.lista] ?? costo;
      // Con costo 0 (todavía no se compra) se publica igual, sin margen que comprobar.
      const cuenta = suyo > 0 ? desglosar({ precio: l.precio, costo: suyo * factor, iva: producto.iva, ico: l.ico }) : null;
      if (cuenta?.utilidad < 0) bajoCosto.push(`${llave}: cuesta ${pesos(suyo * factor)}`);
      return { ...l, nombre: SEDES.find((s) => s.lista === l.lista).nombre, factor, margen: cuenta?.margen ?? null };
    });
    if (cambiaron.length) throw new ErrorSolicitud(`El precio cambió en SIESA mientras liquidaba (${cambiaron.join(", ")}). Actualice los precios y revise de nuevo.`, 409);
    // Se permite, pero nunca sin que la persona haya visto la alerta: el costo pudo subir mientras liquidaba. (Un motivo escrito también vale: así lo manda la versión anterior de la pantalla.)
    if (bajoCosto.length && !solicitud.bajoCosto && solicitud.motivo.length < 5) {
      throw new ErrorSolicitud(`Hay precios por debajo del costo (${bajoCosto.join(", ")}). Actualice el producto y revise la alerta antes de publicar.`);
    }

    const plano = armarPlano({ ...solicitud, lineas });
    const activo = siesa.envioActivo();
    try {
      await bd.crearPublicacion(pool, {
        ...solicitud, descripcion: producto.descripcion, lineas, plano, estado: activo ? "enviando" : "simulada",
        costoPromedio: producto.costoPromedio, ultimoCosto: producto.ultimoCosto, iva: producto.iva,
        usuarioId: usuario.userId, usuarioEmail: usuario.email,
      });
    } catch (error) {
      if (error?.code === "23505") {
        const existente = await bd.consultarPublicacion(pool, solicitud.id);
        if (existente) return existente;
        throw new ErrorSolicitud("Otra persona está publicando precios de este producto. Intente en unos minutos.", 409);
      }
      throw error;
    }
    if (!activo) return bd.consultarPublicacion(pool, solicitud.id);

    const envio = await siesa.publicar(plano);
    const cierre = envio.resultado === "aceptado" ? await resolverLectura({ ...solicitud, lineas })
      : { estado: envio.resultado === "rechazado" ? "rechazada" : "incierta", detalle: envio.detalle };
    await bd.cerrarPublicacion(pool, solicitud.id, { ...cierre, respuesta: envio.respuesta });
    return bd.consultarPublicacion(pool, solicitud.id);
  }

  /** Vuelve a mirar SIESA cuando no se supo si el precio quedó. Nunca reenvía. */
  async function verificar(id) {
    const publicacion = await bd.consultarPublicacion(pool, id);
    if (!publicacion) throw new ErrorSolicitud("La publicación no existe.", 404);
    if (!["incierta", "sin_confirmar"].includes(publicacion.estado)) return publicacion;
    const { estado, detalle } = await resolverLectura(publicacion);
    await bd.cerrarPublicacion(pool, id, { estado, detalle });
    return bd.consultarPublicacion(pool, id);
  }

  /** Qué etiquetas cambia cada tienda en una fecha. Sin fecha: la próxima con cambios. */
  async function etiquetas(pedida) {
    const fechas = await bd.consultarFechasDeCambio(pool, sumarDias(hoy(), -7));
    const fecha = fechas.includes(pedida) ? pedida : fechas.find((f) => f >= hoy()) ?? fechas.at(-1) ?? null;
    const tiendas = fecha ? etiquetasPorTienda(await bd.consultarCambiosDelDia(pool, fecha)) : [];
    // Unidad de negocio y grupo de cada cambio: para mandar a los líderes solo lo de Fruver o de una categoría.
    // Si el maestro no se puede leer, las etiquetas igual salen, sin esos filtros.
    const items = [...new Set(tiendas.flatMap((t) => t.cambios.map((c) => c.item)))];
    const maestro = new Map((items.length ? await productosDe({ items }).catch((error) => { log("[liquidador] etiquetas sin maestro:", error.message); return []; }) : [])
      .map((p) => [p.item, p]));
    for (const t of tiendas) for (const c of t.cambios) Object.assign(c, { negocio: maestro.get(c.item)?.negocio ?? null, grupo: maestro.get(c.item)?.grupo ?? null });
    return { fechas, fecha, tiendas };
  }

  /** Deja leído y guardado para todos lo que tarda, antes de que alguien entre. Solo lee: no publica ni cambia precios. */
  async function preparar() {
    const { productos } = await catalogo({});
    return { productos };
  }

  return { preparar, filtros, catalogo, lote, exactos, validarCompras, ficha, precios, publicar, verificar, etiquetas };
}
