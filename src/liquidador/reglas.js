/* Reglas del liquidador sin base de datos ni red, para probarlas solas. */

import { costoConMerma } from "./calculo.js";

/**
 * Tiendas que se liquidan acá: la lista que cobra y su bodega (medido en ventas_pdv_detalle,
 * 2026-12-15). Villahermosa (lista P02, bodega 00201) tiene caja, pero Compras pidió
 * dejarla fuera: ni se le leen ni se le publican precios, y no cuenta en el margen.
 */
export const SEDES = Object.freeze([
  { lista: "P01", bodega: "PV001", nombre: "Copacabana Principal" },
  { lista: "P03", bodega: "00301", nombre: "Girardota Parque" },
  { lista: "P04", bodega: "00401", nombre: "Girardota Llano" },
  { lista: "P05", bodega: "00501", nombre: "Carnes Barbosa" },
  { lista: "P06", bodega: "00601", nombre: "Las Vegas" },
  { lista: "P07", bodega: "00701", nombre: "Barbosa" },
  { lista: "P08", bodega: "00801", nombre: "San Juan" },
  { lista: "P11", bodega: "01101", nombre: "Carnes López" },
  { lista: "P12", bodega: "01201", nombre: "Machado" },
]);

export const BODEGAS_FUERA = Object.freeze(["00201"]);

/** Reglas de arranque (las de Kevin, con el redondeo a $50 que ya usan los precios). Sin aprobar por compras. */
const POLITICA_FRUVER = { margen: 30, minimo: 18, merma: 10, redondeo: 50 };
const POLITICA_CARNES = { margen: 28, minimo: 18, merma: 8, redondeo: 50 };
const POLITICA_GENERAL = { margen: 22, minimo: 12, merma: 0, redondeo: 50 };

export function politicaInicial(grupo) {
  const codigo = texto(grupo).slice(0, 3);
  if (codigo === "40-") return POLITICA_FRUVER;
  if (codigo === "12-") return POLITICA_CARNES;
  return POLITICA_GENERAL;
}

export const texto = (valor) => String(valor ?? "").trim();

/** Tienda pedida, o null si son todas. */
export function leerTienda(valor) {
  const lista = texto(valor);
  if (!lista) return null;
  if (!SEDES.some((s) => s.lista === lista)) throw new ErrorSolicitud("La tienda no es válida.");
  return lista;
}

/** El conector admite 7 dígitos de ítem. Sin ceros a la izquierda, como en las ventas. */
export function leerItem(valor) {
  const item = texto(valor);
  return /^\d{1,7}$/.test(item) && Number(item) > 0 ? String(Number(item)) : null;
}

export const hoyEnColombia = (ahora = new Date()) =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" }).format(ahora);

export function sumarDias(fecha, dias) {
  const d = new Date(`${fecha}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

/**
 * Tasa de IVA según el tipo de inventario. Coincide con la que cobró la caja en
 * los 8.375 ítems vendidos del 8 al 14 de diciembre. Si el tipo no lo dice, null:
 * un IVA adivinado es un margen falso.
 */
export function ivaDelTipo(tipo) {
  const t = texto(tipo).toUpperCase();
  if (/EXCLUIDO|EXENTO/.test(t)) return 0;
  const tasa = /(\d{1,2})\s*%/.exec(t);
  return tasa ? Number(tasa[1]) : null;
}

/**
 * Precio vigente y próximo programado de cada presentación.
 * Vigente = la activación más reciente que ya llegó. Si ese precio está
 * inactivado NO se revive el anterior: el producto quedó sin precio.
 */
export function preciosPorUnidad(filas, hoy) {
  const unidades = new Map();
  for (const f of filas) {
    if (!unidades.has(f.um)) unidades.set(f.um, { vigente: null, programado: null });
    const u = unidades.get(f.um);
    if (f.desde > hoy) {
      if (!u.programado || f.desde < u.programado.desde) u.programado = f;
    } else if (!u.vigente || f.desde > u.vigente.desde
      || (f.desde === u.vigente.desde && (f.actualizado > u.vigente.actualizado
        || (f.actualizado === u.vigente.actualizado && f.id > u.vigente.id)))) {
      u.vigente = f;
    }
  }
  const salida = {};
  for (const [um, { vigente, programado }] of unidades) {
    const activo = vigente && (!vigente.hasta || vigente.hasta > hoy) && vigente.precio > 0;
    salida[um] = {
      precio: activo ? vigente.precio : null,
      desde: activo ? vigente.desde : null,
      programado: programado ? { precio: programado.precio, desde: programado.desde } : null,
    };
  }
  return salida;
}

/** Una compra en costo por unidad, armado igual que SIESA: sin IVA y con ICO, IBUA e IPCU. */
export function resumirCompra(c) {
  const unidades = Number(c.cantidad);
  const total = Number(c.bruto) - Number(c.descuentos) + Number(c.ico) + Number(c.otros);
  return {
    fecha: c.fecha,
    documento: c.documento,
    proveedor: c.proveedor,
    um: c.um,
    unidades,
    costo: Math.round((total / unidades) * 100) / 100,
    ico: Math.round((Number(c.ico) / unidades) * 10000) / 10000,
  };
}

/**
 * Venta sin IVA, o null si no se puede saber. `impuestos` junta IVA e ICO; el
 * ICO es parte de la venta porque el costo también lo trae.
 */
function ventaNeta({ ventas, impuestos }, iva) {
  if (!(ventas > 0) || iva == null) return null;
  const ico = impuestos - ventas * (iva / 100);
  // Menos del 1 % es redondeo de caja, no impuesto al consumo.
  return ventas + (ico > ventas * 0.01 ? ico : 0);
}
const aDos = (n) => Math.round(n * 100) / 100;

/** Margen (%) y contribución (pesos) de lo vendido en caja, o null si no se pueden saber. */
export function resultadoVendido(venta, iva) {
  const neta = venta ? ventaNeta(venta, iva) : null;
  if (neta == null || !(venta.costo > 0)) return null;
  return { margen: aDos(((neta - venta.costo) / neta) * 100), contribucion: Math.round(neta - venta.costo) };
}

/** Regla de un grupo: la guardada o la de arranque. */
export const politicaDe = (politicas, grupo) => politicas[grupo] ?? politicaInicial(grupo);

/** ¿Se está vendiendo por debajo del margen mínimo de su grupo? */
export const conMargenBajo = (margen, grupo, politicas) => margen != null && margen < politicaDe(politicas, grupo).minimo;

/** Órdenes del listado. Sin dato va al final en los dos sentidos. */
const ORDENES = { margen: (p) => p.margen, contribucion: (p) => p.contribucion, fecha: (p) => p.ultimaCompra };

/** `orden`: "margen", "contribucion" o "fecha"; con "-" adelante, de mayor a menor. Lo ya liquidado cierra la lista. */
export function ordenar(productos, orden) {
  const [, signo, campo] = /^(-?)(\w+)$/.exec(texto(orden)) ?? [];
  const leer = Object.hasOwn(ORDENES, campo ?? "") ? ORDENES[campo] : ORDENES.margen;
  const sentido = signo ? -1 : 1;
  return [...productos].sort((a, b) => {
    if (Boolean(a.liquidado) !== Boolean(b.liquidado)) return a.liquidado ? 1 : -1;
    const [x, y] = [leer(a), leer(b)];
    if (x == null || y == null) return (x == null) - (y == null) || a.descripcion.localeCompare(b.descripcion, "es");
    return (x < y ? -1 : x > y ? 1 : 0) * sentido || a.descripcion.localeCompare(b.descripcion, "es");
  });
}

/**
 * ¿El precio que hoy cobra la caja aguanta el costo de esta compra? `venta` es
 * la del último día que se vendió. El costo lleva la merma del grupo, igual que
 * al liquidar: lo que acá no cumple, en el lote pide precio nuevo.
 */
export function validarCompra({ costo, venta, iva, politica }) {
  const neta = venta && venta.unidades > 0 ? ventaNeta(venta, iva) : null;
  if (neta == null) return { estado: "sin_venta", precio: null, margen: null, contribucion: null };
  const unidad = neta / venta.unidades;
  const contribucion = unidad - costoConMerma(costo, politica.merma);
  const margen = aDos((contribucion / unidad) * 100);
  return {
    estado: contribucion < 0 ? "perdida" : margen < politica.minimo ? "bajo" : "cumple",
    precio: Math.round((venta.ventas + venta.impuestos) / venta.unidades), margen, contribucion: aDos(contribucion),
  };
}

/** Etiquetas que cada tienda debe cambiar. Si un precio se publicó dos veces para el mismo día, vale el último. */
export function etiquetasPorTienda(publicaciones) {
  const cambios = new Map();
  for (const p of publicaciones) {
    for (const l of p.lineas) {
      cambios.set(`${p.item}/${l.lista}/${l.um}`, { item: p.item, descripcion: p.descripcion, lista: l.lista, um: l.um, precioAnterior: l.precioAnterior, precio: l.precio });
    }
  }
  const visibles = [...cambios.values()].filter((c) => c.precio !== c.precioAnterior)
    .sort((a, b) => a.descripcion.localeCompare(b.descripcion, "es") || a.um.localeCompare(b.um));
  return SEDES.map(({ lista, nombre }) => ({
    lista, nombre, cambios: visibles.filter((c) => c.lista === lista).map(({ lista: _lista, ...c }) => c),
  })).filter((t) => t.cambios.length);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DIAS_MAXIMOS = 90;

export class ErrorSolicitud extends Error {
  constructor(mensaje, status = 400) {
    super(mensaje);
    this.status = status;
  }
}

/** Valida la forma de lo que llega del navegador. Lo que depende de SIESA lo revisa el servicio. */
export function leerPublicacion(cuerpo, hoy) {
  const id = texto(cuerpo?.id).toLowerCase();
  if (!UUID.test(id)) throw new ErrorSolicitud("Falta el identificador de la publicación.");
  const item = leerItem(cuerpo?.item);
  if (!item) throw new ErrorSolicitud("El código del producto no es válido.");
  const fecha = texto(cuerpo?.fechaActivacion);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha) || Number.isNaN(Date.parse(`${fecha}T00:00:00Z`)) || sumarDias(fecha, 0) !== fecha) {
    throw new ErrorSolicitud("La fecha de activación no es válida.");
  }
  if (fecha < hoy) throw new ErrorSolicitud("La fecha de activación no puede ser anterior a hoy.");
  if (fecha > sumarDias(hoy, DIAS_MAXIMOS)) throw new ErrorSolicitud(`La fecha de activación no puede pasar de ${DIAS_MAXIMOS} días.`);
  if (!Array.isArray(cuerpo.lineas) || !cuerpo.lineas.length) throw new ErrorSolicitud("No hay precios para publicar.");
  if (cuerpo.lineas.length > 200) throw new ErrorSolicitud("Hay demasiados precios en una sola publicación.");

  const vistas = new Set();
  const lineas = cuerpo.lineas.map((l) => {
    const sede = SEDES.find((s) => s.lista === texto(l?.lista));
    if (!sede) throw new ErrorSolicitud(`La lista ${texto(l?.lista) || "(vacía)"} no es de una tienda.`);
    const um = texto(l.um).toUpperCase();
    if (!/^[A-Z0-9]{1,4}$/.test(um)) throw new ErrorSolicitud("La presentación no es válida.");
    const llave = `${sede.lista}/${um}`;
    if (vistas.has(llave)) throw new ErrorSolicitud(`El precio de ${llave} está repetido.`);
    vistas.add(llave);
    // Pesos enteros: en caja no existen los centavos y el conector rechaza más de 2 decimales.
    if (!Number.isInteger(l.precio) || l.precio <= 0 || l.precio > 1e9) throw new ErrorSolicitud(`El precio de ${llave} debe ser un valor entero mayor que cero.`);
    const ico = l.ico ?? 0;
    if (typeof ico !== "number" || !Number.isFinite(ico) || ico < 0 || ico >= l.precio) throw new ErrorSolicitud(`El ICO de ${llave} no es válido.`);
    const precioAnterior = l.precioAnterior ?? null;
    if (precioAnterior !== null && !(typeof precioAnterior === "number" && precioAnterior > 0)) throw new ErrorSolicitud(`El precio anterior de ${llave} no es válido.`);
    return { lista: sede.lista, um, precio: l.precio, ico: Math.round(ico * 100) / 100, precioAnterior };
  });
  return { id, item, fechaActivacion: fecha, motivo: texto(cuerpo.motivo).slice(0, 500), lineas };
}

export function leerPolitica(cuerpo) {
  const leer = (campo, min, max) => {
    const n = cuerpo?.[campo];
    if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw new ErrorSolicitud(`${campo}: debe estar entre ${min} y ${max}.`);
    return n;
  };
  const politica = { margen: leer("margen", 0, 95), minimo: leer("minimo", 0, 95), merma: leer("merma", 0, 95), redondeo: leer("redondeo", 1, 10000) };
  if (!Number.isInteger(politica.redondeo)) throw new ErrorSolicitud("El redondeo debe ser un número entero de pesos.");
  if (politica.minimo > politica.margen) throw new ErrorSolicitud("El margen mínimo no puede ser mayor que el objetivo.");
  return politica;
}
