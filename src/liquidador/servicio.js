/* El flujo del liquidador: armar la ficha, publicar y comprobar que quedó. */

import { desglosar } from "./calculo.js";
import * as bd from "./consultas.js";
import {
  agrupar, BODEGAS_FUERA, costoVigente, cumpleCambio, ErrorSolicitud, etiquetasPorTienda, hoyEnColombia, ivaDelTipo, leerTienda, liquidar, ordenar,
  politicaDe, politicaInicial, precioDeHoy, preciosPorUnidad, resumirCompra, SEDES, sumarDias, texto, validarCompra,
} from "./reglas.js";
import { armarPlano } from "./siesa.js";

const VIGENCIA_MS = 10 * 60_000;
// Las compras de la base se cargan una vez al día y lo vendido se mira por mes: no hace falta releerlos tan seguido.
const VIGENCIA_LARGA_MS = 60 * 60_000;
export const POR_PAGINA = 25;
const DIAS_VALIDACION = [1, 3, 7, 15, 30];
// Más atrás que esto, el precio de la última venta ya no dice qué cobra hoy la caja.
const DIAS_PRECIO_CAJA = 7;
// Hasta cuántos productos se ponen al día con SIESA antes de ordenar. Con más, solo los de la página.
const TOPE_AL_DIA = 400;
const ESPERA_AL_DIA_MS = 12_000;
const sinTabla = (error) => error?.code === "42P01" || error?.code === "3F000";
const pesos = (n) => `$${Math.round(n).toLocaleString("es-CO")}`;

export function crearServicio({ pool, siesa, ahora = () => new Date(), log = console.error }) {
  const hoy = () => hoyEnColombia(ahora());
  const inicioVentas = () => `${sumarDias(`${hoy().slice(0, 7)}-01`, -1).slice(0, 7)}-01`;

  const bodegasDe = (tienda) => SEDES.filter((s) => !tienda || s.lista === tienda).map((s) => s.bodega);

  // Lecturas grandes: se guardan un rato. Se guarda la PROMESA: la lista y los filtros
  // las piden a la vez y se hace una sola.
  const memoria = new Map();
  function recordar(llave, leer, vigencia = VIGENCIA_MS) {
    const guardada = memoria.get(llave);
    if (guardada && ahora() - guardada.leida <= vigencia) return guardada.valor;
    const propia = { valor: leer(), leida: ahora() };
    memoria.set(llave, propia);
    propia.valor.catch(() => { if (memoria.get(llave) === propia) memoria.delete(llave); });
    return propia.valor;
  }

  /** Lo comprado en los últimos días según SIESA. null = no se pudo leer: se sigue con la base, que va atrasada. */
  const comprasVivas = () => recordar("vivas", () => siesa.leerComprasVivas().catch((error) => {
    log("[liquidador] compras en vivo:", error.message);
    return null;
  }));
  const comprasGuardadas = () => recordar("compras", async () => {
    const porItem = new Map();
    for (const { item, ...c } of await bd.consultarUltimasCompras(pool, BODEGAS_FUERA)) {
      porItem.set(item, [...(porItem.get(item) ?? []), resumirCompra(c)]);
    }
    return porItem;
  }, VIGENCIA_LARGA_MS);
  const ventasCaja = (tienda) => recordar(`precios/${tienda}`, async () => agrupar(
    await bd.consultarPreciosCaja(pool, bodegasDe(tienda), sumarDias(hoy(), -DIAS_PRECIO_CAJA)), (v) => v.item));

  /** Precios activados en SIESA en los últimos días, por producto. Lo ya leído vale VIGENCIA_MS. */
  const cambios = new Map();
  const cambiosDe = (item) => {
    const leido = cambios.get(item);
    return leido && ahora() - leido.leida <= VIGENCIA_MS ? leido.filas : null;
  };

  /** El producto con su precio de hoy y lo que ese precio deja. */
  function conPrecio(p, tienda) {
    const deSiesa = cambiosDe(p.item);
    const precio = precioDeHoy({ ventas: p.ventas, cambios: deSiesa, um: p.unidad, listas: SEDES.filter((s) => !tienda || s.lista === tienda), dia: hoy() });
    // Sin compras propias el costo es el del maestro, que no es confiable: se muestra, pero no se saca margen de él.
    return { ...p, ...precio, alDia: deSiesa !== null, ...liquidar({ ...p, ultimoCosto: p.ultimaCompra && p.ultimoCosto, precio: precio.precio }, p.politica) };
  }

  /** Pone los precios al día con SIESA. Si SIESA falla o tarda, quedan los de la última venta: la lista sale igual. */
  async function ponerAlDia(productos, tienda) {
    const faltan = productos.filter((p) => !cambiosDe(p.item)).map((p) => p.item);
    if (faltan.length) {
      let reloj;
      const lectura = siesa.leerCambios(faltan, sumarDias(hoy(), -DIAS_PRECIO_CAJA)).then((leidos) => {
        for (const [item, filas] of leidos) cambios.set(item, { filas, leida: ahora() });
      }).catch((error) => log("[liquidador] precios en vivo:", error.message));
      await Promise.race([lectura, new Promise((r) => { reloj = setTimeout(r, ESPERA_AL_DIA_MS); })]);
      clearTimeout(reloj);
    }
    return productos.map((p) => conPrecio(p, tienda));
  }
  const vendidos = (tienda) => recordar(`vendidos/${tienda}`, async () => new Set(await bd.consultarVendidos(pool, bodegasDe(tienda), inicioVentas())), VIGENCIA_LARGA_MS);

  /** Hasta cuándo están al día los costos que se muestran. */
  async function costosAlDia() {
    const [vivas, hasta] = await Promise.all([comprasVivas(), recordar("carga", () => bd.consultarCargaCompras(pool))]);
    return { enVivo: vivas !== null, hasta };
  }

  /** El maestro sin búsqueda se filtra en memoria: releer 13.800 filas por cada orden o filtro tardaba varios segundos. */
  async function productosDe(pedido) {
    if (texto(pedido.q)) return bd.consultarCatalogo(pool, pedido);
    const elegidos = Object.keys(bd.DIMENSIONES).filter((campo) => texto(pedido[campo]));
    return (await recordar("maestro", () => bd.consultarCatalogo(pool, {}))).filter((p) => elegidos.every((campo) => p[campo] === texto(pedido[campo])));
  }

  /** Productos del maestro con su costo, el precio que cobra la caja, lo que deja y lo que se sugiere. */
  async function armar(pedido, tienda) {
    const [filas, compras, vivas, ventas, politicas, liquidados] = await Promise.all([
      productosDe(pedido), comprasGuardadas(), comprasVivas(), ventasCaja(tienda), bd.consultarPoliticas(pool), bd.consultarLiquidados(pool)]);
    const dias = new Map(liquidados.map((l) => [l.item, l.dia]));
    return filas.map(({ tipo, costoPromedio, ultimoCosto, ...p }) => {
      const base = { ...p, iva: ivaDelTipo(tipo), ...costoVigente({ costoPromedio, ultimoCosto }, compras.get(p.item) ?? [], vivas?.get(p.item)) };
      const dia = dias.get(p.item);
      return conPrecio({
        ...base, ventas: ventas.get(p.item) ?? [], politica: politicaDe(politicas, p.grupo),
        // Se publicó un precio después de la última compra: ya se atendió.
        liquidado: dia && dia >= (base.ultimaCompra ?? dia) ? dia : null,
      }, tienda);
    });
  }

  /** Todo lo que cumple los filtros. */
  async function elegir(filtrosMaestro, { cambio, tienda: pedida, q }) {
    const tienda = leerTienda(pedida);
    // Quien busca un producto por nombre lo encuentra aunque la tienda no lo haya vendido.
    const [productos, deTienda] = await Promise.all([armar(filtrosMaestro, tienda), tienda && !texto(q) ? vendidos(tienda) : null]);
    return productos.filter((p) => cumpleCambio(p, cambio) && (!deTienda || deTienda.has(p.item)));
  }

  async function exigirItem(item) {
    const producto = await bd.consultarItem(pool, item);
    if (!producto) throw new ErrorSolicitud("El producto no existe en el maestro de SIESA.", 404);
    const [filas, vivas] = await Promise.all([bd.consultarCompras(pool, producto.item, BODEGAS_FUERA), comprasVivas()]);
    const compras = filas.map(resumirCompra);
    const { compra, ico: _ico, ...costo } = costoVigente(producto, compras, vivas?.get(producto.item));
    return {
      producto: { ...producto, ...costo, iva: ivaDelTipo(producto.tipo) },
      // La compra de hoy que todavía no está en la base va primera en la lista.
      compras: compra && compra !== compras[0] ? [compra, ...compras] : compras,
    };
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

  async function filtros(pedido) {
    const acotado = texto(pedido.cambio) || texto(pedido.tienda);
    return bd.consultarFiltros(pool, pedido, acotado ? (await elegir({}, { cambio: pedido.cambio, tienda: pedido.tienda })).map((p) => p.item) : null);
  }

  /** La lista filtrada y en orden. El margen depende del precio: se filtra por él cuando ya está al día. */
  async function listar(pedido) {
    const porMargen = texto(pedido.cambio) === "margen";
    let productos = await elegir(pedido, porMargen ? { ...pedido, cambio: "" } : pedido);
    if (productos.length <= TOPE_AL_DIA) productos = await ponerAlDia(productos, leerTienda(pedido.tienda));
    return ordenar(porMargen ? productos.filter((p) => cumpleCambio(p, "margen")) : productos, pedido.orden);
  }

  async function catalogo(pedido) {
    const [productos, costos] = await Promise.all([listar(pedido), costosAlDia()]);
    const pagina = Math.min(Math.max(Math.trunc(Number(pedido.pagina)) || 1, 1), 1000);
    const enPagina = ordenar(await ponerAlDia(productos.slice((pagina - 1) * POR_PAGINA, pagina * POR_PAGINA), leerTienda(pedido.tienda)), pedido.orden);
    return {
      items: enPagina.map(({ compra: _compra, ventas: _ventas, politica: _politica, ...p }) => p),
      preciosAlDia: enPagina.every((p) => p.alDia),
      costos, total: productos.length, hayMas: productos.length > pagina * POR_PAGINA, pagina,
    };
  }

  /** Los códigos de la lista completa, para liquidarla entera. */
  const codigos = async (pedido) => ({ items: (await listar(pedido)).map((p) => p.item) });

  /** La última compra de cada producto, frente al precio que hoy cobra la caja. */
  async function validarCompras(pedido) {
    const dias = DIAS_VALIDACION.includes(Number(pedido.dias)) ? Number(pedido.dias) : 7;
    const desde = sumarDias(hoy(), 1 - dias);
    const tienda = leerTienda(pedido.tienda);
    const [productos, costos] = await Promise.all([armar({}, tienda), costosAlDia()]);
    const peorPrimero = (a, b) => (a.margen == null) - (b.margen == null) || a.margen - b.margen;
    const comprados = productos.filter((p) => p.ultimaCompra >= desde).sort(peorPrimero);
    // Al día van los de peor margen: son los que se van a revisar.
    const alDia = await ponerAlDia(comprados.slice(0, TOPE_AL_DIA), tienda);
    return { dias, costos, preciosAlDia: alDia.every((p) => p.alDia), compras: [...alDia, ...comprados.slice(TOPE_AL_DIA)].sort(peorPrimero).map(({ compra, ...p }) => ({
      item: p.item, descripcion: p.descripcion, grupo: p.grupo, negocio: p.negocio, liquidado: p.liquidado, costoAnterior: p.costoAnterior,
      fecha: compra.fecha, documento: compra.documento, proveedor: compra.proveedor ?? null, costo: p.ultimoCosto, iva: p.iva, ico: p.ico, minimo: p.minimo,
      precio: p.precio, fechaVenta: p.fechaPrecio, margen: p.margen, contribucion: p.contribucion, estado: validarCompra(p),
    })) };
  }

  async function ficha(item) {
    const { producto, compras } = await exigirItem(item);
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
      // `merma` en 0: Compras no la usa. Va porque la versión anterior de la pantalla todavía la lee.
      politica: politica ? { ...politica, merma: 0, guardada: true } : { ...politicaInicial(producto.grupo), merma: 0, guardada: false },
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

    const { producto, compras } = await exigirItem(solicitud.item);
    cambios.delete(producto.item); // Al volver a la lista se lee otra vez su precio.
    if (!producto.activo) throw new ErrorSolicitud("El producto está inactivo en SIESA.");
    if (producto.iva == null) throw new ErrorSolicitud("SIESA no indica el IVA de este producto. Corrija el tipo de inventario antes de publicar.");
    const costo = producto.ultimoCosto;
    if (!(costo > 0)) throw new ErrorSolicitud("El producto no tiene costo en SIESA: no se puede comprobar el margen.");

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
