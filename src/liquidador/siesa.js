/* =============================================================================
   SIESA para el liquidador: leer precios, costos y presentaciones, y publicar.

   LEER PRECIOS SIN PAGINAR. `API_v2_ItemsPrecios` trae TODO el historial y no
   tiene orden estable: entre página y página repite filas y se saltea otras.
   Medido el 2026-12-15 con la Pilsen 330 (ítem 2582): 531 filas, 455 distintas,
   y en P01 salía vigente el precio de 2022 ($2.500) cuando la caja cobra $3.200.
   Por eso se pide una lista a la vez, y si el resultado llena la página se parte
   por fechas hasta que cada pedazo entre entero en UNA página.

   Los textos del filtro van con comillas simples DOBLES: ''P01''.

   RELEER EL ICO: la consulta estándar no lo trae. Se usa una propia de Connekta,
   `merkahorro__precios_ico` (docs/CONSULTA_ICO_CONNEKTA.md). No admite filtros,
   pero trae primero lo último que se modificó: lo recién publicado está arriba.

   PUBLICAR: un solo POST al conector PRECIOS_ICO_MERKAHORRO (265127), sin
   reintento interno. Está APAGADO salvo que LIQUIDADOR_SIESA_ENVIO=1: apagado,
   se arma y se guarda todo, pero no se llama a SIESA.
   ============================================================================= */

import { agrupar, texto } from "./reglas.js";

const FILAS_PAGINA = 100;
const ESPERA_MS = 30_000;
const FILAS_ICO = 1000;
const PAGINAS_ICO = 3;
const FILAS_COMPRAS = 1000;
const PAGINAS_COMPRAS = 12;
const PARTES = 6;
const ITEMS_POR_CONSULTA = 15;
const UNIDADES_POR_CONSULTA = 40;
// Connekta admite 25 consultas simultáneas en TODA la empresa y responde 429 a las demás.
const ESPERAS_TOPE_MS = [600, 1500, 3500];
const DIA = 86_400_000;
const PRIMERA_FECHA = Date.parse("2015-01-01T00:00:00Z");

const fechaDe = (ms) => new Date(ms).toISOString().slice(0, 10);
const enTexto = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? ""));

export class ErrorSiesa extends Error {}

/** Corre `tarea` sobre cada elemento, de a `limite` a la vez. */
export async function enTandas(elementos, limite, tarea) {
  const salida = new Array(elementos.length);
  let siguiente = 0;
  await Promise.all(Array.from({ length: Math.min(limite, elementos.length) }, async () => {
    while (siguiente < elementos.length) {
      const i = siguiente++;
      salida[i] = await tarea(elementos[i]);
    }
  }));
  return salida;
}

/** Decimal de ancho fijo del conector: 15 enteros, punto y 4 decimales. */
export function decimalSiesa(valor, nombre) {
  if (typeof valor !== "number" || !Number.isFinite(valor) || valor < 0 || valor >= 1e15) throw new RangeError(`${nombre}: valor fuera de rango.`);
  return valor.toFixed(4).padStart(20, "0");
}

/**
 * El cuerpo del conector. El ICO viaja en CADA cambio: la fecha de activación es
 * parte de la llave, así que el de la fecha anterior no acompaña al precio nuevo.
 * La sección de impuestos se omite si no hay ninguno: los conectores de SIESA
 * rechazan las secciones vacías y los impuestos en cero.
 */
export function armarPlano({ item, fechaActivacion, lineas }) {
  if (!lineas.length) throw new RangeError("No hay precios para enviar.");
  const fecha = fechaActivacion.replaceAll("-", "");
  const plano = {
    Precios: lineas.map((l) => ({
      "COD LISTA DE PRECIOS": l.lista,
      "COD ITEM": item,
      "FECHA ACTIVACION AAAAMMDD": fecha,
      "U.M.": l.um,
      PRECIO: decimalSiesa(l.precio, "PRECIO"),
    })),
  };
  const conIco = lineas.filter((l) => l.ico > 0);
  if (conIco.length) {
    plano["Impuestos en valor"] = conIco.map((l) => ({
      COD_LISTA_PRECIOS: l.lista,
      COD_ITEM: item,
      "FECHA_ACTIVACION AAAAMMDD": fecha,
      COD_UN_MEDIDA: l.um,
      VALOR_ICO: decimalSiesa(l.ico, "VALOR_ICO"),
    }));
  }
  return plano;
}

/** El conector responde 200 aunque rechace: manda el cuerpo. */
function detalleRechazo(cuerpo) {
  const errores = cuerpo.Errores ?? cuerpo.errores ?? cuerpo.detalle ?? cuerpo.mensaje;
  const renglones = Array.isArray(errores) ? errores : [errores];
  return renglones.map((e) => (e && typeof e === "object"
    ? [texto(e.f_valor), texto(e.f_detalle)].filter(Boolean).join(": ") || JSON.stringify(e)
    : texto(e))).filter(Boolean).join(" · ").slice(0, 800) || "SIESA no dio detalle.";
}

/** Días por consulta al leer los productos creados: son unos 75 al mes. */
const DIAS_CREADOS = 20;

export function crearSiesa({ env = process.env, fetchImpl = globalThis.fetch, esperar = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = {}) {
  const idCompania = () => env.CONNEKTA_ID_COMPANIA || "7375";
  const credenciales = () => ({ conniKey: env.CONNI_KEY || "", conniToken: env.CONNI_TOKEN || "" });
  const envioActivo = () => env.LIQUIDADOR_SIESA_ENVIO === "1";

  function exigirCredenciales() {
    if (!env.CONNI_KEY || !env.CONNI_TOKEN) throw new ErrorSiesa("El servidor no tiene configurado el acceso a SIESA.");
  }

  const pedir = async (...pedido) => (await pedirPagina(...pedido)).filas;

  async function pedirPagina(base, descripcion, paginacion, parametros) {
    const query = new URLSearchParams({ idCompania: idCompania(), descripcion, paginacion, ...(parametros && { parametros }) });
    let respuesta;
    try {
      respuesta = await fetchImpl(`${base}?${query}`, { headers: credenciales(), signal: AbortSignal.timeout(ESPERA_MS) });
    } catch (error) {
      throw Object.assign(new ErrorSiesa("SIESA no respondió a tiempo."), { cause: error, reintentable: true });
    }
    const cuerpo = await respuesta.json().catch(() => null);
    if (respuesta.status === 400 && /no se encontraron registros/i.test(enTexto(cuerpo?.detalle))) return { filas: [], paginas: 0, registros: 0 };
    const filas = cuerpo?.detalle?.Table ?? cuerpo?.detalle?.Datos;
    if (!respuesta.ok || cuerpo?.codigo !== 0 || !Array.isArray(filas)) {
      throw Object.assign(new ErrorSiesa(`SIESA respondió ${respuesta.status} al consultar ${descripcion}.`), { reintentable: respuesta.status >= 500, ocupado: respuesta.status === 429 });
    }
    // Un filtro mal escrito no da error: devuelve una fila con `alerta`.
    if (filas.some((f) => f?.alerta)) throw new ErrorSiesa(`SIESA no aceptó el filtro de ${descripcion}.`);
    return { filas, paginas: Number(cuerpo.detalle["total_páginas"]) || 1, registros: Number(cuerpo.detalle.total_registros) || filas.length };
  }

  async function conReintento(tarea) {
    exigirCredenciales();
    for (let ocupado = 0, fallas = 0; ;) {
      try {
        return await tarea();
      } catch (error) {
        if (error.ocupado && ocupado < ESPERAS_TOPE_MS.length) {
          // Con algo de azar, para que los que esperan no vuelvan todos juntos.
          await esperar(ESPERAS_TOPE_MS[ocupado++] * (0.7 + Math.random() * 0.6));
        } else if (!error.reintentable || fallas++) throw error;
      }
    }
  }

  const leer = (descripcion, parametros) => conReintento(() => pedir(
    env.SIESA_ESTANDAR_URL || "https://servicios.siesacloud.com/api/siesa/v3/ejecutarconsultaestandar",
    descripcion, `numPag=1|tamPag=${FILAS_PAGINA}`, parametros));

  /**
   * ICO que SIESA guardó en cada precio: `{ "P01/P6": 3053 }`. null = el precio
   * quedó sin impuesto. La llave que falta = no apareció entre lo más reciente.
   */
  async function leerIcoLista(item, fechaActivacion, llaves) {
    const base = env.SIESA_CONNEKTA_URL || "https://servicios.siesacloud.com/api/connekta/v3/ejecutarconsulta";
    const icos = {};
    for (let pagina = 1; pagina <= PAGINAS_ICO; pagina++) {
      const filas = await conReintento(() => pedir(base, "merkahorro__precios_ico", `numPag=${pagina}|tamPag=${FILAS_ICO}`));
      for (const f of filas) {
        if (Number(f.Item) !== Number(item) || texto(f.FechaActivacion).slice(0, 10) !== fechaActivacion) continue;
        const llave = `${texto(f.Lista)}/${texto(f.UM).toUpperCase()}`;
        // Un precio puede tener otros impuestos además del ICO: cada uno es una fila.
        if (texto(f.Impuesto) === "ICO") icos[llave] = Number(f.Valor);
        else icos[llave] ??= null;
      }
      if (filas.length < FILAS_ICO || llaves.every((l) => l in icos)) break;
    }
    return icos;
  }

  /**
   * Las compras de cada producto en los días más recientes, en vivo: la última de cada bodega, proveedor, día y costo. Es la consulta de María José, de
   * Compras (docs/CONSULTA_COSTOS_CONNEKTA.md): la base se carga una vez al día y lo de hoy llega mañana.
   */
  async function leerComprasVivas(avisar = () => {}) {
    const base = env.SIESA_CONNEKTA_URL || "https://servicios.siesacloud.com/api/connekta/v3/ejecutarconsulta";
    let leidas = 0;
    const leerPagina = async (n) => {
      const pagina = await conReintento(() => pedirPagina(base, "merkahorro_compras_marginador", `numPag=${n}|tamPag=${FILAS_COMPRAS}`));
      leidas += pagina.filas.length;
      avisar(leidas, Math.max(leidas, pagina.registros));
      return pagina;
    };
    const primera = await leerPagina(1);
    if (primera.paginas > PAGINAS_COMPRAS) throw new ErrorSiesa(`La consulta de compras trae ${primera.paginas} páginas: hay que acortarle los días en Connekta.`);
    const resto = await enTandas(Array.from({ length: Math.max(0, primera.paginas - 1) }, (_, i) => i + 2), 4, leerPagina);
    const porItem = new Map();
    for (const f of [primera, ...resto].flatMap((p) => p.filas)) {
      // `Valor_subtotal_local` y los impuestos vienen por PAQUETE si se compró en P6; el costo promedio, siempre por unidad.
      const [item, costo, subtotal] = [texto(f.Item), Number(f.Costo_promedio_uni), Number(f.Valor_subtotal_local)];
      // Subtotal 0 = bonificada: no dice el costo.
      if (!item || !(costo > 0) || !(subtotal > 0)) continue;
      const impuestos = Number(f.Vlr_imp_ICO) + Number(f.Vlr_imp_IBUAA) + Number(f.Vlr_imp_IPCU);
      const factor = Math.max(1, Math.round((subtotal + impuestos) / costo));
      const compra = {
        fecha: texto(f.Fecha).slice(0, 10), documento: texto(f.Documento), orden: Number(f.RowIdMovimiento), costo, bodega: texto(f.Bodega),
        ico: Math.round((Number(f.Vlr_imp_ICO) / factor) * 10000) / 10000,
        proveedor: texto(f.Proveedor).replace(/^\S+ - /, ""), um: texto(f.UM_inv), unidades: Number(f.Cantidad_inv) * factor,
      };
      // Qué bodegas cuentan depende del negocio del producto (ultimaCompraViva, comprasDe).
      const delItem = porItem.get(item) ?? new Map();
      const llave = `${compra.bodega}|${compra.proveedor}|${compra.fecha}|${Math.round(costo)}`;
      if (!(delItem.get(llave)?.orden > compra.orden)) delItem.set(llave, compra);
      porItem.set(item, delItem);
    }
    return new Map([...porItem].map(([item, compras]) => [item, [...compras.values()]]));
  }

  /** Lee un tramo de fechas [desde, hasta) completo, partiéndolo si llena la página. */
  async function leerTramo(filtro, desde, hasta) {
    const filas = await leer("API_v2_ItemsPrecios",
      `${filtro} and f126_fecha_activacion>=''${fechaDe(desde)}'' and f126_fecha_activacion<''${fechaDe(hasta)}''`);
    if (filas.length < FILAS_PAGINA) return filas;
    const dias = Math.round((hasta - desde) / DIA);
    if (dias <= 1) throw new ErrorSiesa("SIESA tiene demasiados precios en un mismo día para este producto.");
    const paso = Math.max(1, Math.ceil(dias / PARTES)) * DIA;
    const tramos = [];
    for (let d = desde; d < hasta; d += paso) tramos.push(leerTramo(filtro, d, Math.min(d + paso, hasta)));
    return (await Promise.all(tramos)).flat();
  }

  /**
   * Precios de un ítem en una lista. Con el historial corto vienen todos. Con uno largo, los
   * recientes completos y, de cada presentación de `unidades` que no tenga uno ya rigiendo, los suyos viejos.
   */
  async function leerPreciosLista(item, lista, { hoy, unidades = [] }) {
    const filtro = `f120_id=${item} and f126_id_lista_precio=''${lista}''`;
    let filas = await leer("API_v2_ItemsPrecios", filtro);
    if (filas.length >= FILAS_PAGINA) {
      const fin = Date.parse(`${hoy}T00:00:00Z`) + 800 * DIA;
      const reciente = Date.parse(`${hoy}T00:00:00Z`) - 120 * DIA;
      filas = await leerTramo(filtro, reciente, fin);
      const yaRigen = new Set(filas.filter((f) => texto(f.f126_fecha_activacion).slice(0, 10) <= hoy).map((f) => texto(f.f126_id_unidad_medida).toUpperCase()));
      const faltan = unidades.filter((um) => !yaRigen.has(um));
      if (!unidades.length || faltan.some((um) => !/^[A-Z0-9]+$/.test(um))) {
        filas = filas.concat(await leerTramo(filtro, PRIMERA_FECHA, reciente));
      } else {
        // Casi siempre es una presentación que nunca tuvo precio: una consulta vacía, no años de historial.
        for (const um of faltan) {
          const deUm = `${filtro} and f126_id_unidad_medida=''${um}''`;
          const suyas = await leer("API_v2_ItemsPrecios", deUm);
          filas = filas.concat(suyas.length < FILAS_PAGINA ? suyas : await leerTramo(deUm, PRIMERA_FECHA, reciente));
        }
      }
    }
    return leerFilas(filas, item).filter((f) => f.lista === lista);
  }

  /**
   * Los precios que empezaron a regir desde `desde` para MUCHOS productos: `Map(item → filas)`. El filtro
   * admite varios ítems, así que 300 productos salen en unas 20 consultas y 3 segundos (2026-12-16).
   * Con `soloEmpaques`, únicamente los de presentaciones distintas de la unidad.
   */
  async function leerCambios(items, desde, { soloEmpaques = false } = {}) {
    const inicio = Date.parse(`${desde}T00:00:00Z`);
    const extra = soloEmpaques ? " and f126_id_unidad_medida<>''UND'' and f126_id_unidad_medida<>''KL''" : "";
    const filas = await leerJuntos(items, ITEMS_POR_CONSULTA,
      (grupo) => leer("API_v2_ItemsPrecios", `f120_id in (${grupo.join(",")}) and f126_fecha_activacion>=''${desde}''${extra}`),
      (item) => leerTramo(`f120_id=${item}${extra}`, inicio, inicio + 1600 * DIA));
    return new Map(items.map((item) => [item, leerFilas(filas.get(Number(item)) ?? [], item)]));
  }

  /** Filas de muchos ítems, de a grupos; el grupo que llena la página se parte. `solo` lee el ítem que no entra ni solo. */
  async function leerJuntos(items, cuantos, leerGrupo, solo) {
    const completo = async (grupo) => {
      const filas = await leerGrupo(grupo);
      if (filas.length < FILAS_PAGINA) return filas;
      if (grupo.length === 1) return solo(grupo[0]);
      const mitad = Math.ceil(grupo.length / 2);
      return (await Promise.all([completo(grupo.slice(0, mitad)), completo(grupo.slice(mitad))])).flat();
    };
    const grupos = [];
    for (let i = 0; i < items.length; i += cuantos) grupos.push(items.slice(i, i + cuantos));
    return agrupar((await enTandas(grupos, 6, completo)).flat(), (f) => Number(f.f120_id));
  }

  const leerFilas = (filas, item) => filas.filter((f) => Number(f.f126_id_cia ?? 1) === 1 && Number(f.f120_id) === Number(item))
    .map((f) => {
      const desde = texto(f.f126_fecha_activacion).slice(0, 10);
      const precio = Number(f.f126_precio);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(desde) || !Number.isFinite(precio)) throw new ErrorSiesa("SIESA devolvió un precio sin fecha o sin valor.");
      return {
        lista: texto(f.f126_id_lista_precio),
        um: texto(f.f126_id_unidad_medida).toUpperCase(),
        precio,
        desde,
        hasta: texto(f.f126_fecha_inactivacion).slice(0, 10) || null,
        actualizado: texto(f.f126_fecha_ts_actualizacion || f.f126_fecha_ts_creacion),
        id: Number(f.f126_rowid) || 0,
      };
    });

  /**
   * Precios de un ítem en varias listas: `{ P01: [...] }`. Dos de cada tres productos entran
   * completos en una o dos consultas sin filtrar por lista (medido en 15); el resto, lista por lista.
   */
  async function leerPrecios(item, listas, opciones) {
    if (listas.length > 1) {
      const filtro = `f120_id=${item}`;
      let partes = [await leer("API_v2_ItemsPrecios", filtro)];
      if (partes[0].length >= FILAS_PAGINA) {
        const corte = fechaDe(Date.parse(`${opciones.hoy}T00:00:00Z`) - 365 * DIA);
        partes = await Promise.all(["<", ">="].map((signo) => leer("API_v2_ItemsPrecios", `${filtro} and f126_fecha_activacion${signo}''${corte}''`)));
      }
      if (partes.every((p) => p.length < FILAS_PAGINA)) {
        const filas = leerFilas(partes.flat(), item);
        return Object.fromEntries(listas.map((lista) => [lista, filas.filter((f) => f.lista === lista)]));
      }
    }
    return Object.fromEntries(await enTandas(listas, 5, async (lista) => [lista, await leerPreciosLista(item, lista, opciones)]));
  }

  /** Presentaciones del ítem con su factor: `{ um: "P6", factor: 6 }`. */
  const leerUnidades = async (item) => (await leerUnidadesDe([item])).get(item);

  /** Las de muchos ítems: `Map(item → presentaciones)`. */
  async function leerUnidadesDe(items) {
    const filas = await leerJuntos(items, UNIDADES_POR_CONSULTA, (grupo) => leer("API_v2_ItemsUnidadesMedida", `f120_id in (${grupo.join(",")})`),
      () => { throw new ErrorSiesa("SIESA devolvió demasiadas presentaciones para un producto."); });
    return new Map(items.map((item) => [item, (filas.get(Number(item)) ?? []).filter((f) => Number(f.f120_id_cia ?? 1) === 1)
      .map((f) => ({ um: texto(f.f122_id_unidad).toUpperCase(), factor: Number(f.f122_factor) }))
      .filter((u) => u.um && u.factor > 0)
      .sort((a, b) => a.factor - b.factor || a.um.localeCompare(b.um))]));
  }

  /** Productos de SIESA como vienen de `API_v2_Items`. No trae grupo, marca ni proveedor: eso llega con la réplica. */
  const comoProductos = (filas) => new Map(filas.filter((f) => Number(f.f120_id_cia ?? 1) === 1).map((f) => [String(f.f120_id), {
    item: String(f.f120_id), descripcion: texto(f.f120_descripcion), unidad: texto(f.f120_id_unidad_inventario) || null,
    codigoTipo: texto(f.f120_id_tipo_inv_serv), impuesto: texto(f.f120_id_grupo_impositivo), creado: texto(f.f120_fecha_creacion).slice(0, 16),
  }]));
  /** Los productos creados en SIESA desde ese día. La réplica no guarda la fecha de creación. */
  const leerCreados = (desde, hoy) => leerItemsPorFecha("f120_fecha_creacion", desde, hoy);
  /** Los que se modificaron desde ese día: por ahí llega un cambio de nombre. */
  const leerModificados = (desde, hoy) => leerItemsPorFecha("f120_fecha_actualizacion", desde, hoy);

  /** Productos por código, con `activo`. Los que SIESA no tiene no vienen. */
  async function leerItems(items) {
    const [productos, activos] = await Promise.all([
      leerJuntos(items, UNIDADES_POR_CONSULTA, (grupo) => leer("API_v2_Items", `f120_id in (${grupo.join(",")})`), () => []), leerActivos(items)]);
    return new Map([...comoProductos([...productos.values()].flat())].map(([item, p]) => [item, { ...p, activo: activos.has(item) }]));
  }
  /** Cuáles de esos productos están activos. */
  async function leerActivos(items) {
    const filas = await leerJuntos(items, UNIDADES_POR_CONSULTA, (grupo) => leer("API_v2_ItemsExtensiones", `f120_id in (${grupo.join(",")})`), () => []);
    return new Set([...filas.values()].flat().filter((f) => Number(f.f120_id_cia ?? 1) === 1 && Number(f.f121_ind_estado) === 1).map((f) => String(f.f120_id)));
  }

  async function leerItemsPorFecha(campo, desde, hoy) {
    // La página trae pocas filas y paginar puede repetir: se lee por tramos de días, y el que se llena se parte.
    const tramo = async (inicio, fin) => {
      const filas = await leer("API_v2_Items", `${campo}>=''${fechaDe(inicio)}'' and ${campo}<''${fechaDe(fin)}''`);
      if (filas.length < FILAS_PAGINA) return filas;
      const dias = Math.round((fin - inicio) / DIA);
      if (dias <= 1) throw new ErrorSiesa("SIESA tiene demasiados productos creados o modificados en un mismo día.");
      const medio = inicio + Math.floor(dias / 2) * DIA;
      return (await Promise.all([tramo(inicio, medio), tramo(medio, fin)])).flat();
    };
    const [inicio, fin] = [Date.parse(`${desde}T00:00:00Z`), Date.parse(`${hoy}T00:00:00Z`) + DIA];
    const tramos = [];
    for (let d = inicio; d < fin; d += DIAS_CREADOS * DIA) tramos.push([d, Math.min(d + DIAS_CREADOS * DIA, fin)]);
    const filas = (await Promise.all(tramos.map((t) => tramo(...t)))).flat();
    return comoProductos(filas);
  }

  /** Costo promedio y existencia por bodega, en vivo (t400). */
  async function leerCostosBodega(item) {
    const filas = await leer("API_v2_Inventarios_InvFecha", `f120_id=${item}`);
    if (filas.length >= FILAS_PAGINA) throw new ErrorSiesa("SIESA devolvió el inventario incompleto.");
    const bodegas = {};
    for (const f of filas) {
      if (Number(f.f120_id_cia ?? 1) !== 1 || Number(f.f120_id) !== Number(item)) continue;
      const b = (bodegas[texto(f.f150_id)] ??= { existencia: 0, costo: null });
      const existencia = Number(f.f400_cant_existencia_1) || 0;
      const costo = Number(f.f400_costo_prom_uni);
      b.existencia += existencia;
      // Sin existencia el promedio es un residuo contable (hay negativos): no se muestra como costo.
      if (existencia > 0 && costo > 0) b.costo = costo;
    }
    return bodegas;
  }

  /** @returns {Promise<{resultado: "aceptado"|"rechazado"|"incierto", detalle: string|null, respuesta?: unknown}>} */
  async function publicar(plano) {
    if (!env.CONNI_KEY || !env.CONNI_TOKEN) return { resultado: "rechazado", detalle: "El servidor no tiene configurado el acceso a SIESA." };
    const base = env.SIESA_IMPORTAR_URL || "https://servicios.siesacloud.com/api/siesa/v3.1/conectoresimportar";
    const query = new URLSearchParams({
      idCompania: idCompania(), idSistema: env.SIESA_IMPORTAR_ID_SISTEMA || "1",
      idDocumento: "265127", nombreDocumento: "PRECIOS_ICO_MERKAHORRO",
    });
    let respuesta;
    try {
      respuesta = await fetchImpl(`${base}?${query}`, {
        method: "POST", headers: { ...credenciales(), "Content-Type": "application/json" },
        body: JSON.stringify(plano), signal: AbortSignal.timeout(60_000),
      });
    } catch (error) {
      return { resultado: "incierto", detalle: `SIESA no respondió: ${error.message}` };
    }
    const cuerpo = await respuesta.json().catch(() => null);
    if (respuesta.status >= 500 || cuerpo == null || typeof cuerpo !== "object") {
      return { resultado: "incierto", detalle: `SIESA respondió ${respuesta.status} sin un resultado claro.`, respuesta: cuerpo };
    }
    const errores = cuerpo.Errores ?? cuerpo.errores;
    if (!respuesta.ok || (cuerpo.codigo != null && Number(cuerpo.codigo) !== 0) || (Array.isArray(errores) && errores.length) || cuerpo.error) {
      return { resultado: "rechazado", detalle: detalleRechazo(cuerpo), respuesta: cuerpo };
    }
    return { resultado: "aceptado", detalle: null, respuesta: cuerpo };
  }

  return { envioActivo, leerCambios, leerPrecios, leerPreciosLista, leerIcoLista, leerComprasVivas, leerUnidades, leerUnidadesDe, leerCostosBodega, leerCreados, leerModificados, leerItems, leerActivos, publicar };
}
