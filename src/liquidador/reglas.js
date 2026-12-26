/* Reglas del liquidador sin base de datos ni red, para probarlas solas. */

import { desglosar, ErrorCalculo, sugerir } from "./calculo.js";

/**
 * Tiendas que se liquidan acá: la lista que cobra y su bodega (medido en ventas_pdv_detalle,
 * 2026-12-15). Una tienda con `negocios` se liquida solo en esas unidades de negocio.
 * `aparte`: el negocio en que va por su cuenta. Villahermosa compra ella misma casi todo su Fruver y lo cobra
 * distinto (16 de 113 precios iguales a los de Copacabana, 2026-12-26): ahí solo cuenta si es la ÚNICA tienda
 * elegida. Así «todas las tiendas» no le pisa los precios, ni sus compras cambian el costo de las demás.
 */
// `carniceria`: vende algo de los otros negocios, pero un producto nuevo de esos no se activa ahí por defecto.
export const SEDES = Object.freeze([
  { lista: "P01", bodega: "PV001", nombre: "Copacabana Principal" },
  { lista: "P02", bodega: "00201", nombre: "Villahermosa", negocios: ["Carnes", "Fruver"], aparte: "Fruver" },
  { lista: "P03", bodega: "00301", nombre: "Girardota Parque" },
  { lista: "P04", bodega: "00401", nombre: "Girardota Llano" },
  { lista: "P05", bodega: "00501", nombre: "Carnes Barbosa", carniceria: true },
  { lista: "P06", bodega: "00601", nombre: "Las Vegas" },
  { lista: "P07", bodega: "00701", nombre: "Barbosa" },
  { lista: "P08", bodega: "00801", nombre: "San Juan" },
  { lista: "P11", bodega: "01101", nombre: "Carnes López", carniceria: true },
  { lista: "P12", bodega: "01201", nombre: "Machado" },
]);

const seLiquida = (sede, negocio) => !sede.negocios || sede.negocios.includes(negocio);
const vaAparte = (sede, negocio) => Boolean(sede.aparte) && sede.aparte === negocio;

/** De las tiendas elegidas, en las que se liquida un producto de ese negocio. La que va aparte, solo si es la única. */
export const sedesDel = (negocio, sedes = SEDES) => sedes.filter((s) => seLiquida(s, negocio) && (!vaAparte(s, negocio) || sedes.length === 1));

/** Todas las tiendas donde se le puede poner precio, con `aparte: true` en la que hay que elegir sola. */
export const sedesPosibles = (negocio, sedes = SEDES) => sedes.filter((s) => seLiquida(s, negocio))
  .map(({ aparte, negocios: _negocios, ...s }) => (vaAparte({ aparte }, negocio) ? { ...s, aparte: true } : s));

/** Bodegas cuyas compras no cuentan para el costo general de un producto de ese negocio. */
export const bodegasFueraDel = (negocio) => SEDES.filter((s) => !sedesDel(negocio).includes(s)).map((s) => s.bodega);

/** Bodegas que en el costo general solo cuentan en Carnes (para la consulta de todas las últimas compras). */
export const BODEGAS_SOLO_CARNES = Object.freeze(SEDES.filter((s) => bodegasFueraDel("Fruver").includes(s.bodega)).map((s) => s.bodega));

/** La tienda elegida, si va por su cuenta en ese negocio; si no, null. */
export const sedeAparte = (negocio, sedes) => (sedes?.length === 1 && vaAparte(sedes[0], negocio) ? sedes[0] : null);

/** De las compras en vivo de un producto (la última de cada bodega), la última que cuenta para su negocio. */
export function ultimaCompraViva(compras, negocio) {
  const fuera = bodegasFueraDel(negocio);
  return (compras ?? []).filter((c) => !fuera.includes(c.bodega))
    .reduce((ultima, c) => (!ultima || c.fecha > ultima.fecha || (c.fecha === ultima.fecha && c.orden > ultima.orden) ? c : ultima), null);
}

/** Reglas de arranque (las de Kevin, con el redondeo a $50 que ya usan los precios). Sin aprobar por compras. */
const POLITICA_FRUVER = { margen: 30, minimo: 18, redondeo: 50 };
// Carnes en 21 y no en 28: lo pidió Compras (2026-12-21).
const POLITICA_CARNES = { margen: 21, minimo: 18, redondeo: 50 };
const POLITICA_GENERAL = { margen: 22, minimo: 12, redondeo: 50 };

export function politicaInicial(grupo, negocio) {
  // Recién creado: todavía no se sabe el grupo, pero sí de qué negocio es.
  if (!texto(grupo)) return negocio === "Fruver" ? POLITICA_FRUVER : negocio === "Carnes" ? POLITICA_CARNES : POLITICA_GENERAL;
  const codigo = texto(grupo).slice(0, 3);
  if (codigo === "40-") return POLITICA_FRUVER;
  if (codigo === "12-") return POLITICA_CARNES;
  return POLITICA_GENERAL;
}

export const texto = (valor) => String(valor ?? "").trim();

/** Tiendas pedidas ("P01,P03"), como sedes. Vacío = todas. */
export function leerTiendas(valor) {
  const listas = texto(valor).split(",").map(texto).filter(Boolean);
  if (!listas.length) return SEDES;
  if (listas.some((l) => !SEDES.some((s) => s.lista === l))) throw new ErrorSolicitud("La tienda no es válida.");
  return SEDES.filter((s) => listas.includes(s.lista));
}

/** Códigos pedidos juntos ("123,456"), sin repetir. */
export function leerItems(valor, maximo) {
  const items = [...new Set(texto(valor).split(",").map(leerItem))];
  if (items.includes(null)) throw new ErrorSolicitud("Hay un código de producto que no es válido.");
  if (items.length > maximo) throw new ErrorSolicitud(`Pida hasta ${maximo} productos por vez.`);
  return items;
}

/** Filtros del listado: campo del producto → nombre de su lista de opciones. */
export const DIMENSIONES = Object.freeze({ negocio: "negocios", proveedor: "proveedores", marca: "marcas", grupo: "grupos", subgrupo: "subgrupos" });

/** ¿Cumple los filtros elegidos? `menos` deja uno sin mirar. */
export const cumpleFiltros = (producto, filtros, menos) => Object.keys(DIMENSIONES)
  .every((campo) => campo === menos || !texto(filtros[campo]) || producto[campo] === texto(filtros[campo]));

/**
 * Opciones de cada filtro con cuántos productos tiene. Cada lista se acota con los
 * OTROS filtros elegidos, no con el propio: así se puede cambiar de marca sin quitarla.
 */
export function contarOpciones(productos, filtros) {
  return Object.fromEntries(Object.entries(DIMENSIONES).map(([campo, lista]) => {
    const totales = new Map();
    for (const p of productos) if (p[campo] != null && cumpleFiltros(p, filtros, campo)) totales.set(p[campo], (totales.get(p[campo]) ?? 0) + 1);
    return [lista, [...totales].map(([valor, total]) => ({ valor, total })).sort((a, b) => a.valor.localeCompare(b.valor, "es"))];
  }));
}

/** El conector admite 7 dígitos de ítem. Sin ceros a la izquierda, como en las ventas. */
export function leerItem(valor) {
  const item = texto(valor);
  return /^\d{1,7}$/.test(item) && Number(item) > 0 ? String(Number(item)) : null;
}

// Uno solo: crearlo en cada llamada costaba la mitad del tiempo de la lista, que pregunta el día miles de veces (2026-12-22).
const DIA_COLOMBIA = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Bogota" });
export const hoyEnColombia = (ahora = new Date()) => DIA_COLOMBIA.format(ahora);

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

/** Grupos impositivos de SIESA que llevan impuesto al consumo, y los que no. Salen de comparar 7.666 productos y 766 licores (2026-12-22). */
const IMPUESTOS_CON_ICO = ["1913", "1914", "1916", "1920"];
const IMPUESTOS_SIN_ICO = ["0000", "0001", "0009", "0010", "0011", "0012", "0014", "0100", "0101", "0501", "1901", "1915", "1922", "1923", "1924", "1925"];
export const exigeIco = (deSiesa) => IMPUESTOS_CON_ICO.includes(deSiesa?.impuesto);

/**
 * Un producto que SIESA ya tiene y la réplica todavía no, con la forma del maestro. null = no es de los que se liquidan.
 * Si su tipo o su impuesto no se conocen queda sin IVA, y así no se puede publicar: no se adivina.
 */
export function productoProvisional({ item, descripcion, unidad, codigoTipo, impuesto, creado }, tipos) {
  const tipo = tipos[codigoTipo] ?? "";
  if (tipo ? !/^INVENTARIO/i.test(tipo) : !/^IN/i.test(codigoTipo)) return null;
  const conocido = IMPUESTOS_CON_ICO.includes(impuesto) || IMPUESTOS_SIN_ICO.includes(impuesto);
  return {
    item, descripcion, grupo: null, subgrupo: null, proveedor: null, marca: null, unidad,
    negocio: /FRUVER/i.test(tipo) ? "Fruver" : /CARNES/i.test(tipo) ? "Carnes" : "Abarrotes",
    tipo: conocido ? tipo : "", activo: true, descodificado: false, nuevo: true, costoPromedio: null, ultimoCosto: null, provisional: true, creado, exigeIco: exigeIco({ impuesto }),
  };
}

/** ¿Lo encuentra la búsqueda? El mismo criterio que `consultarCatalogo`. */
export function cumpleBusqueda({ item, descripcion }, q) {
  const palabras = texto(q).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const nombre = descripcion.toLowerCase();
  if (palabras.length === 1 && /^\d+$/.test(palabras[0])) {
    const codigo = palabras[0].replace(/^0+(?=\d)/, "");
    return nombre.includes(codigo) || (palabras[0].length > 1 ? item.includes(codigo) : item === codigo);
  }
  return palabras.every((p) => nombre.includes(p));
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
 * Con qué costo se liquida: la última compra. `compras` va de la más reciente a la más
 * vieja; `viva` es la última que SIESA ya tiene y puede no estar en la base. Un producto
 * que nunca se compró (los transformados) se queda con el costo del maestro.
 */
/**
 * Un producto sin compras y sin costo cuesta 0, esté o no vendiéndose ya: el maestro trae a veces un costo de relleno
 * ($1) que inventaría márgenes. Sin costo no hay margen ni sugerido; el precio se escribe a mano.
 */
export const costoSinCompra = (costo) => (!costo.ultimaCompra && !(costo.ultimoCosto > 1) ? { ...costo, ultimoCosto: 0 } : costo);

export function costoVigente(maestro, compras, viva = null) {
  const guardada = compras[0] ?? null;
  const ultima = viva && (!guardada || (viva.fecha >= guardada.fecha && viva.documento !== guardada.documento))
    ? viva : guardada;
  const anterior = ultima && compras.find((c) => c.fecha < ultima.fecha);
  return {
    ultimoCosto: ultima?.costo ?? maestro.ultimoCosto ?? maestro.costoPromedio ?? null,
    ultimaCompra: ultima?.fecha ?? null,
    costoAnterior: anterior?.costo ?? null,
    compraAnterior: anterior?.fecha ?? null,
    ico: ultima?.ico ?? 0,
    compra: ultima,
  };
}

/* ── Costos por tienda y por proveedor ─────────────────────────────────────── */

/** Lo que dice qué compra es: dos renglones iguales del mismo día son la misma. */
const llaveCompra = (c) => `${c.bodega}|${c.proveedor}|${c.fecha}|${Math.round(c.costo)}`;

/** Las compras recientes de la base más las que SIESA ya tiene, sin repetir y de la más nueva a la más vieja. */
export function juntarCompras(guardadas = [], vivas = []) {
  const enVivo = [...(vivas ?? [])].sort((a, b) => b.orden - a.orden);
  const vistas = new Set(enVivo.map(llaveCompra));
  // El orden es estable: el mismo día, lo leído en vivo va antes, y lo de la base ya viene ordenado.
  return [...enVivo, ...guardadas.filter((c) => !vistas.has(llaveCompra(c)))].sort((a, b) => b.fecha.localeCompare(a.fecha));
}

/**
 * Las compras que cuentan para un producto de ese negocio; con `sedes`, solo las que llegaron a esas tiendas.
 * Una bodega que no es de ninguna tienda es el CEDI (PV009), por donde entra casi todo el Fruver: surte a todas.
 * La tienda que va aparte cuesta lo que ella compró; solo si no compró, lo del CEDI.
 */
export function comprasDe(compras, negocio, sedes = null) {
  const aparte = sedeAparte(negocio, sedes);
  const propias = aparte ? compras.filter((c) => c.bodega === aparte.bodega) : [];
  if (propias.length) return propias;
  const fuera = bodegasFueraDel(negocio);
  return compras.filter((c) => !fuera.includes(c.bodega)
    && (!sedes || sedes.some((s) => s.bodega === c.bodega) || !SEDES.some((s) => s.bodega === c.bodega)));
}

/** El costo por unidad de cada tienda, `{ P01: 1200 }`: su última compra (o la del CEDI). La que no compró no aparece. */
export const costoPorTienda = (compras, negocio) => Object.fromEntries(SEDES.filter((s) => seLiquida(s, negocio)).flatMap((s) => {
  const costo = comprasDe(compras, negocio, [s])[0]?.costo;
  return costo ? [[s.lista, costo]] : [];
}));

const DIAS_COSTOS = 7;
/** Por debajo de 1 % la diferencia es de redondeo de la factura. */
const DIFERENCIA_COSTOS = 1.01;

/**
 * Los distintos costos con que entró un producto: lo último de cada proveedor en cada bodega, en los 7 días
 * anteriores a la última compra. Vacío si todos costaron lo mismo. `compras` va de la más nueva a la más vieja.
 */
export function costosDistintos(compras) {
  if (!compras.length) return [];
  const desde = sumarDias(compras[0].fecha, 1 - DIAS_COSTOS);
  const ultimoDia = new Map();
  const costos = new Map();
  for (const c of compras) {
    const origen = `${c.bodega}|${c.proveedor}`;
    if (c.fecha < desde || c.fecha < (ultimoDia.get(origen) ?? "")) continue;
    ultimoDia.set(origen, c.fecha);
    const llave = `${c.proveedor}|${Math.round(c.costo)}`;
    const lugar = SEDES.find((s) => s.bodega === c.bodega)?.nombre ?? "CEDI";
    const previo = costos.get(llave);
    if (!previo) costos.set(llave, { proveedor: c.proveedor, costo: c.costo, ico: c.ico, fecha: c.fecha, lugares: [lugar] });
    else if (!previo.lugares.includes(lugar)) previo.lugares.push(lugar);
  }
  const lista = [...costos.values()];
  const valores = lista.map((c) => c.costo);
  return Math.max(...valores) >= Math.min(...valores) * DIFERENCIA_COSTOS ? lista : [];
}

/** Cambio de costo que ya vale la pena mirar: 2 % distinto del de la compra anterior. */
const CAMBIOS = {
  subio: (p) => p.costoAnterior != null && p.ultimoCosto > p.costoAnterior * 1.02,
  bajo: (p) => p.costoAnterior != null && p.ultimoCosto < p.costoAnterior * 0.98,
  margen: (p) => p.margen != null && p.margen < p.minimo,
  nuevos: (p) => Boolean(p.nuevo),
};
export const cumpleCambio = (producto, cambio) => !Object.hasOwn(CAMBIOS, texto(cambio)) || CAMBIOS[cambio](producto);

const intentar = (cuenta) => {
  try {
    return cuenta();
  } catch (error) {
    if (!(error instanceof ErrorCalculo)) throw error;
    return null;
  }
};

/** Qué deja hoy una presentación y qué precio se le sugiere, contra la última compra. Costo, ICO y precio van en la misma presentación. */
export function liquidar({ ultimoCosto: costo, iva, ico, precio }, politica) {
  const hoy = precio == null ? null : intentar(() => desglosar({ precio, costo, iva, ico }));
  return {
    margen: hoy?.margen ?? null,
    contribucion: hoy?.utilidad ?? null,
    sugerido: intentar(() => sugerir({ costo, iva, ico, objetivo: politica.margen, redondeo: politica.redondeo })),
    objetivo: politica.margen, minimo: politica.minimo, redondeo: politica.redondeo,
  };
}

/** `Map(llave → filas)`. Map.groupBy pide Node 21 y acá se admite el 20. */
export function agrupar(filas, llaveDe) {
  const grupos = new Map();
  for (const fila of filas) {
    const llave = llaveDe(fila);
    if (grupos.has(llave)) grupos.get(llave).push(fila);
    else grupos.set(llave, [fila]);
  }
  return grupos;
}

/**
 * El precio de una presentación en una tienda. `ventas` es la última venta de cada presentación en cada
 * tienda (va un día atrás) y `cambios`, los precios que SIESA activó en los últimos días: manda el
 * cambio si empezó a regir el día de esa venta o después. null = no se sabe.
 */
export function precioEnTienda({ ventas, cambios, um, dia }, { lista, bodega }) {
  const venta = ventas.find((v) => v.bodega === bodega && v.um === um);
  const cambio = preciosPorUnidad((cambios ?? []).filter((c) => c.lista === lista && c.um === um), dia)[um];
  const programado = cambio?.programado ?? null;
  if (cambio?.precio != null && (!venta || cambio.desde >= venta.fecha)) return { precio: cambio.precio, desde: cambio.desde, programado };
  return venta || programado ? { precio: venta?.precio ?? null, desde: venta?.fecha ?? null, programado } : null;
}

/** El precio de hoy de una presentación entre varias tiendas: el más bajo; `mayor` avisa si otra cobra más. */
export function precioDeHoy({ ventas, cambios, um, sedes, dia }) {
  const precios = sedes.flatMap((sede) => precioEnTienda({ ventas, cambios, um, dia }, sede)?.precio ?? []);
  const fechas = ventas.filter((v) => v.um === um && sedes.some((s) => s.bodega === v.bodega)).map((v) => v.fecha).sort();
  const base = { fechaPrecio: fechas.at(-1) ?? null, mayor: null };
  if (!precios.length) return { ...base, precio: null };
  const [menor, mayor] = [Math.min(...precios), Math.max(...precios)];
  return { ...base, precio: menor, mayor: mayor > menor ? mayor : null };
}

/**
 * Con qué presentaciones se vende un producto: las que vendió la caja o cambiaron de precio en SIESA hace
 * poco, `[{ um: "P6", factor: 6 }]`. SIESA tiene 8.417 empaques y la mayoría son solo de compra (2026-12-16).
 * Si no se sabe de ninguna, la unidad del producto.
 */
export function presentacionesDe({ ventas, cambios, unidad, factores, sedes, dia }) {
  const vistas = new Map();
  for (const v of ventas) if (sedes.some((s) => s.bodega === v.bodega)) vistas.set(v.um, v.factor);
  const propios = (cambios ?? []).filter((c) => sedes.some((s) => s.lista === c.lista));
  for (const [um, filas] of agrupar(propios, (c) => c.um)) {
    const factor = um === unidad ? 1 : factores?.get(um);
    if (vistas.has(um) || !factor) continue;
    if ([...agrupar(filas, (f) => f.lista).values()].some((f) => preciosPorUnidad(f, dia)[um].precio != null)) vistas.set(um, factor);
  }
  if (!vistas.size) vistas.set(unidad ?? "UND", 1);
  return [...vistas].map(([um, factor]) => ({ um, factor })).sort((a, b) => a.factor - b.factor || a.um.localeCompare(b.um));
}

/** Regla de un grupo: la guardada o la de arranque. */
export const politicaDe = (politicas, grupo, negocio) => politicas[grupo] ?? politicaInicial(grupo, negocio);

/** Órdenes del listado: uno por columna. Sin dato va al final en los dos sentidos. */
const ORDENES = {
  producto: (p) => p.descripcion, fecha: (p) => p.ultimaCompra, costo: (p) => p.ultimoCosto && p.ultimoCosto * (p.factor ?? 1), precio: (p) => p.precio,
  margen: (p) => p.margen, contribucion: (p) => p.contribucion, objetivo: (p) => p.objetivo, sugerido: (p) => p.sugerido, creado: (p) => p.creado,
};

/** Qué tanto coincide un producto con el código buscado: el mismo, termina así, empieza así, lo contiene, o solo está en el nombre. */
export function coincidencia({ item }, q) {
  const codigo = texto(q).replace(/^0+(?=\d)/, "");
  if (item === codigo) return 0;
  return item.endsWith(codigo) ? 1 : item.startsWith(codigo) ? 2 : item.includes(codigo) ? 3 : 4;
}

/** `orden`: el nombre de la columna; con "-" adelante, de mayor a menor. Lo ya liquidado cierra la lista.
 * "coincidencia" es para buscar un código (`q`): primero el que más se parece y, entre iguales, el creado más reciente. */
export function ordenar(productos, orden, q) {
  if (texto(orden) === "coincidencia") {
    return ordenar(productos).sort((a, b) => coincidencia(a, q) - coincidencia(b, q) || (b.creado ?? "").localeCompare(a.creado ?? ""));
  }
  const [, signo, campo] = /^(-?)(\w+)$/.exec(texto(orden)) ?? [];
  const leer = Object.hasOwn(ORDENES, campo ?? "") ? ORDENES[campo] : ORDENES.margen;
  const sentido = signo ? -1 : 1;
  return [...productos].sort((a, b) => {
    if (Boolean(a.liquidado) !== Boolean(b.liquidado)) return a.liquidado ? 1 : -1;
    const [x, y] = [leer(a), leer(b)];
    if (x == null || y == null) return (x == null) - (y == null) || a.descripcion.localeCompare(b.descripcion, "es");
    return (typeof x === "string" ? x.localeCompare(y, "es") : x - y) * sentido || a.descripcion.localeCompare(b.descripcion, "es");
  });
}

/** ¿El precio que hoy cobra la caja todavía deja el margen mínimo con el costo de la última compra? */
export function validarCompra({ margen, contribucion, minimo }) {
  if (margen == null) return "sin_venta";
  return contribucion < 0 ? "perdida" : margen < minimo ? "bajo" : "cumple";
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
  // `bajoCosto`: la persona vio la alerta de que hay precios por debajo del costo y siguió.
  return { id, item, fechaActivacion: fecha, motivo: texto(cuerpo.motivo).slice(0, 500), bajoCosto: cuerpo.bajoCosto === true, lineas };
}

export function leerPolitica(cuerpo) {
  const leer = (campo, min, max) => {
    const n = cuerpo?.[campo];
    if (typeof n !== "number" || !Number.isFinite(n) || n < min || n > max) throw new ErrorSolicitud(`${campo}: debe estar entre ${min} y ${max}.`);
    return n;
  };
  const politica = { margen: leer("margen", 0, 95), minimo: leer("minimo", 0, 95), redondeo: leer("redondeo", 1, 10000) };
  if (!Number.isInteger(politica.redondeo)) throw new ErrorSolicitud("El redondeo debe ser un número entero de pesos.");
  if (politica.minimo > politica.margen) throw new ErrorSolicitud("El margen mínimo no puede ser mayor que el objetivo.");
  return politica;
}
