/* El flujo del liquidador: armar la ficha, publicar y comprobar que quedó. */

import { desglosar } from "./calculo.js";
import * as bd from "./consultas.js";
import {
  BODEGAS_FUERA, conMargenBajo, ErrorSolicitud, etiquetasPorTienda, hoyEnColombia, ivaDelTipo, leerTienda, ordenar, politicaDe,
  politicaInicial, preciosPorUnidad, resultadoVendido, resumirCompra, SEDES, sumarDias, texto, validarCompra,
} from "./reglas.js";
import { armarPlano } from "./siesa.js";

const VIGENCIA_VENTAS_MS = 10 * 60_000;
export const POR_PAGINA = 25;
const DIAS_VALIDACION = [1, 3, 7, 15, 30];
// Más atrás que esto, el precio del último día vendido ya no dice qué cobra hoy la caja.
const DIAS_PRECIO_CAJA = 14;
const sinTabla = (error) => error?.code === "42P01" || error?.code === "3F000";
const pesos = (n) => `$${Math.round(n).toLocaleString("es-CO")}`;

export function crearServicio({ pool, siesa, ahora = () => new Date(), log = console.error }) {
  const hoy = () => hoyEnColombia(ahora());
  const inicioVentas = () => `${sumarDias(`${hoy().slice(0, 7)}-01`, -1).slice(0, 7)}-01`;

  const bodegasDe = (tienda) => SEDES.filter((s) => !tienda || s.lista === tienda).map((s) => s.bodega);

  // Suma toda la venta de dos meses: se guarda un rato por tienda. Se guarda la PROMESA:
  // el listado y los filtros la piden a la vez y se calcula una sola.
  const ventas = new Map();
  function ventasDe(tienda) {
    const guardada = ventas.get(tienda);
    if (guardada && ahora() - guardada.leidas <= VIGENCIA_VENTAS_MS) return guardada.porItem;
    const porItem = bd.consultarVentas(pool, bodegasDe(tienda), inicioVentas()).then((filas) => new Map(filas.map((v) => [v.item, v])));
    const propia = { porItem, leidas: ahora() };
    ventas.set(tienda, propia);
    porItem.catch(() => { if (ventas.get(tienda) === propia) ventas.delete(tienda); });
    return porItem;
  }

  /** Códigos a los que se limita el listado, o null. Una tienda limita a lo que ella vende. */
  async function itemsPermitidos(pedido) {
    const tienda = leerTienda(pedido.tienda);
    if (pedido.cambio !== "margen") return tienda && !texto(pedido.q) ? [...(await ventasDe(tienda)).keys()] : null;
    const [vendibles, vendido, politicas] = await Promise.all([bd.consultarVendibles(pool), ventasDe(tienda), bd.consultarPoliticas(pool)]);
    return vendibles.filter((p) => conMargenBajo(resultadoVendido(vendido.get(p.item), ivaDelTipo(p.tipo))?.margen, p.grupo, politicas)).map((p) => p.item);
  }

  async function exigirItem(item) {
    const producto = await bd.consultarItem(pool, item);
    if (!producto) throw new ErrorSolicitud("El producto no existe en el maestro de SIESA.", 404);
    return { ...producto, iva: ivaDelTipo(producto.tipo) };
  }

  /**
   * ICO del producto. La compra dice cuánto vale HOY el impuesto; la caja, cuánto
   * se está cobrando. Pueden no coincidir: justamente se corrige al liquidar.
   */
  async function leerIco(producto, compras) {
    const conIco = compras.find((c) => c.ico > 0);
    const sospechoso = conIco || /^(41|17)-/.test(texto(producto.grupo));
    const ico = { compra: conIco ? { porUnidad: conIco.ico, fecha: conIco.fecha } : null, caja: {}, cajaLeida: true };
    if (!sospechoso) return ico;
    try {
      for (const f of await bd.consultarIcoCaja(pool, producto.item)) ico.caja[`${f.lista}/${f.um}`] = f.ico;
    } catch (error) {
      log("[liquidador] ICO de caja:", error.message);
      ico.cajaLeida = false;
    }
    return ico;
  }

  const filtros = async (pedido) => bd.consultarFiltros(pool, pedido, await itemsPermitidos(pedido));

  /** Todo lo que cumple los filtros, con su margen y contribución de caja, en el orden pedido. */
  async function listar(pedido) {
    const tienda = leerTienda(pedido.tienda);
    const [filas, vendido, politicas] = await Promise.all([
      bd.consultarCatalogo(pool, pedido), ventasDe(tienda), pedido.cambio === "margen" ? bd.consultarPoliticas(pool) : null]);
    const productos = filas.map(({ tipo, ...p }) => {
      const iva = ivaDelTipo(tipo);
      return { ...p, iva, margen: null, contribucion: null, ...resultadoVendido(vendido.get(p.item), iva) };
    }).filter((p) => (!politicas || conMargenBajo(p.margen, p.grupo, politicas))
      // Quien busca un producto por nombre lo encuentra aunque la tienda no lo haya vendido.
      && (!tienda || texto(pedido.q) || vendido.has(p.item)));
    return ordenar(productos, pedido.orden);
  }

  async function catalogo(pedido) {
    const productos = await listar(pedido);
    const pagina = Math.min(Math.max(Math.trunc(Number(pedido.pagina)) || 1, 1), 1000);
    return {
      items: productos.slice((pagina - 1) * POR_PAGINA, pagina * POR_PAGINA),
      total: productos.length, hayMas: productos.length > pagina * POR_PAGINA, pagina,
    };
  }

  /** Los códigos de la lista completa, para liquidarla entera. */
  const codigos = async (pedido) => ({ items: (await listar(pedido)).map((p) => p.item) });

  /** La última compra de cada producto, frente al precio que hoy cobra la caja. */
  async function validarCompras(pedido) {
    const tienda = leerTienda(pedido.tienda);
    const dias = DIAS_VALIDACION.includes(Number(pedido.dias)) ? Number(pedido.dias) : 7;
    const [compras, cajas, politicas] = await Promise.all([
      bd.consultarComprasRecientes(pool, sumarDias(hoy(), 1 - dias), BODEGAS_FUERA),
      bd.consultarUltimaVenta(pool, bodegasDe(tienda), sumarDias(hoy(), -DIAS_PRECIO_CAJA)),
      bd.consultarPoliticas(pool)]);
    const porItem = new Map(cajas.map((v) => [v.item, v]));
    return { dias, compras: compras.map((c) => {
      const { costo, ico, ...compra } = resumirCompra(c);
      const iva = ivaDelTipo(c.tipo);
      const politica = politicaDe(politicas, c.grupo);
      const venta = porItem.get(c.item);
      return {
        item: c.item, descripcion: c.descripcion, grupo: c.grupo, negocio: c.negocio, liquidado: c.liquidado, costoPromedio: c.costoPromedio,
        fecha: compra.fecha, documento: compra.documento, proveedor: compra.proveedor, costo, iva, ico, minimo: politica.minimo, merma: politica.merma,
        fechaVenta: venta?.fecha ?? null, ...validarCompra({ costo, venta, iva, politica }),
      };
    }).sort((a, b) => (a.margen == null) - (b.margen == null) || a.margen - b.margen) };
  }

  async function ficha(item) {
    const producto = await exigirItem(item);
    const compras = (await bd.consultarCompras(pool, item)).map(resumirCompra);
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
      compras: compras.slice(0, 6),
      ico: await leerIco(producto, compras),
      politica: politica ? { ...politica, guardada: true } : { ...politicaInicial(producto.grupo), guardada: false },
      hoy: hoy(),
      // Sin las tablas propias se puede simular, pero no publicar.
      historialListo: listo,
      envioActivo: siesa.envioActivo(),
    };
  }

  /** Precio de cada tienda y presentación, y costo por bodega, en vivo desde SIESA. */
  async function precios(item, listas = SEDES.map((s) => s.lista)) {
    const dia = hoy();
    const unidades = await siesa.leerUnidades(item);
    if (!unidades.length) throw new ErrorSolicitud("SIESA no tiene presentaciones para este producto.", 404);
    const nombres = unidades.map((u) => u.um);
    const [porLista, bodegas] = await Promise.all([
      siesa.leerPrecios(item, listas, { hoy: dia, unidades: nombres }),
      // El costo por bodega es informativo: si falla, no tumba los precios.
      siesa.leerCostosBodega(item).catch((error) => { log("[liquidador] costo por bodega:", error.message); return null; }),
    ]);
    return {
      hoy: dia,
      unidades,
      costosLeidos: bodegas !== null,
      sedes: SEDES.filter((s) => listas.includes(s.lista)).map((s) => ({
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

    const producto = await exigirItem(solicitud.item);
    if (!producto.activo) throw new ErrorSolicitud("El producto está inactivo en SIESA.");
    if (producto.iva == null) throw new ErrorSolicitud("SIESA no indica el IVA de este producto. Corrija el tipo de inventario antes de publicar.");
    const costo = Math.max(producto.costoPromedio ?? 0, producto.ultimoCosto ?? 0);
    if (!(costo > 0)) throw new ErrorSolicitud("El producto no tiene costo en SIESA: no se puede comprobar el margen.");

    const compras = (await bd.consultarCompras(pool, producto.item)).map(resumirCompra);
    const ico = await leerIco(producto, compras);
    const tieneIco = ico.compra || Object.values(ico.caja).some((v) => v > 0);
    const actual = await precios(producto.item, [...new Set(solicitud.lineas.map((l) => l.lista))]);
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
      const cuenta = desglosar({ precio: l.precio, costo: costo * factor, iva: producto.iva, ico: l.ico });
      if (cuenta.utilidad < 0) bajoCosto.push(llave);
      return { ...l, nombre: SEDES.find((s) => s.lista === l.lista).nombre, factor, margen: cuenta.margen };
    });
    if (cambiaron.length) throw new ErrorSolicitud(`El precio cambió en SIESA mientras liquidaba (${cambiaron.join(", ")}). Actualice los precios y revise de nuevo.`, 409);
    if (bajoCosto.length && solicitud.motivo.length < 5) {
      throw new ErrorSolicitud(`Hay precios por debajo del costo de ${pesos(costo)} por unidad (${bajoCosto.join(", ")}). Escriba el motivo para publicarlos.`);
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
    return { fechas, fecha, tiendas: fecha ? etiquetasPorTienda(await bd.consultarCambiosDelDia(pool, fecha)) : [] };
  }

  return { filtros, catalogo, codigos, validarCompras, ficha, precios, publicar, verificar, etiquetas };
}
