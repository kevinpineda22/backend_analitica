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

import { agrupar, BODEGAS_FUERA, texto } from "./reglas.js";

const FILAS_PAGINA = 100;
const ESPERA_MS = 30_000;
const FILAS_ICO = 1000;
const PAGINAS_ICO = 3;
const FILAS_COMPRAS = 1000;
const PAGINAS_COMPRAS = 20;
const PARTES = 6;
const ITEMS_POR_CONSULTA = 15;
// Connekta admite 25 consultas simultáneas en TODA la empresa y responde 429 a las demás.
const ESPERAS_TOPE_MS = [600, 1500, 3500];
const DIA = 86_400_000;
const PRIMERA_FECHA = Date.parse("2015-01-01T00:00:00Z");

const fechaDe = (ms) => new Date(ms).toISOString().slice(0, 10);
const enTexto = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? ""));

export class ErrorSiesa extends Error {}

/** Corre `tarea` sobre cada elemento, de a `limite` a la vez. */
async function enTandas(elementos, limite, tarea) {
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

export function crearSiesa({ env = process.env, fetchImpl = globalThis.fetch, esperar = (ms) => new Promise((r) => { setTimeout(r, ms); }) } = {}) {
  const idCompania = () => env.CONNEKTA_ID_COMPANIA || "7375";
  const credenciales = () => ({ conniKey: env.CONNI_KEY || "", conniToken: env.CONNI_TOKEN || "" });
  const envioActivo = () => env.LIQUIDADOR_SIESA_ENVIO === "1";

  function exigirCredenciales() {
    if (!env.CONNI_KEY || !env.CONNI_TOKEN) throw new ErrorSiesa("El servidor no tiene configurado el acceso a SIESA.");
  }

  async function pedir(base, descripcion, paginacion, parametros) {
    const query = new URLSearchParams({ idCompania: idCompania(), descripcion, paginacion, ...(parametros && { parametros }) });
    let respuesta;
    try {
      respuesta = await fetchImpl(`${base}?${query}`, { headers: credenciales(), signal: AbortSignal.timeout(ESPERA_MS) });
    } catch (error) {
      throw Object.assign(new ErrorSiesa("SIESA no respondió a tiempo."), { cause: error, reintentable: true });
    }
    const cuerpo = await respuesta.json().catch(() => null);
    if (respuesta.status === 400 && /no se encontraron registros/i.test(enTexto(cuerpo?.detalle))) return [];
    const filas = cuerpo?.detalle?.Table ?? cuerpo?.detalle?.Datos;
    if (!respuesta.ok || cuerpo?.codigo !== 0 || !Array.isArray(filas)) {
      throw Object.assign(new ErrorSiesa(`SIESA respondió ${respuesta.status} al consultar ${descripcion}.`), { reintentable: respuesta.status >= 500, ocupado: respuesta.status === 429 });
    }
    // Un filtro mal escrito no da error: devuelve una fila con `alerta`.
    if (filas.some((f) => f?.alerta)) throw new ErrorSiesa(`SIESA no aceptó el filtro de ${descripcion}.`);
    return filas;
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
   * Última compra de cada producto en los días más recientes, en vivo (docs/CONSULTA_COSTOS_CONNEKTA.md):
   * la base se carga una vez al día y las compras de hoy llegan al día siguiente.
   */
  async function leerComprasVivas() {
    const base = env.SIESA_CONNEKTA_URL || "https://servicios.siesacloud.com/api/connekta/v3/ejecutarconsulta";
    const porItem = new Map();
    for (let pagina = 1; ; pagina++) {
      if (pagina > PAGINAS_COMPRAS) throw new ErrorSiesa("SIESA devolvió demasiadas compras recientes.");
      const filas = await conReintento(() => pedir(base, "merkahorro_liquidador_compras", `numPag=${pagina}|tamPag=${FILAS_COMPRAS}`));
      for (const f of filas) {
        const [item, costo] = [texto(f.Item), Number(f.Costo)];
        if (!item || !(costo > 0) || !(Number(f.Cantidad) > 0) || BODEGAS_FUERA.includes(texto(f.Bodega))) continue;
        const compra = { fecha: texto(f.Fecha).slice(0, 10), documento: `${texto(f.Tipo)}-${texto(f.Nro).padStart(8, "0")}`, orden: Number(f.Movimiento), costo };
        const previa = porItem.get(item);
        if (!previa || compra.fecha > previa.fecha || (compra.fecha === previa.fecha && compra.orden > previa.orden)) porItem.set(item, compra);
      }
      if (filas.length < FILAS_COMPRAS) return porItem;
    }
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
   */
  async function leerCambios(items, desde) {
    const inicio = Date.parse(`${desde}T00:00:00Z`);
    const leerGrupo = async (grupo) => {
      const filas = await leer("API_v2_ItemsPrecios", `f120_id in (${grupo.join(",")}) and f126_fecha_activacion>=''${desde}''`);
      if (filas.length < FILAS_PAGINA) return filas;
      if (grupo.length === 1) return leerTramo(`f120_id=${grupo[0]}`, inicio, inicio + 800 * DIA);
      const mitad = Math.ceil(grupo.length / 2);
      return (await Promise.all([leerGrupo(grupo.slice(0, mitad)), leerGrupo(grupo.slice(mitad))])).flat();
    };
    const grupos = [];
    for (let i = 0; i < items.length; i += ITEMS_POR_CONSULTA) grupos.push(items.slice(i, i + ITEMS_POR_CONSULTA));
    const filas = agrupar((await enTandas(grupos, 6, leerGrupo)).flat(), (f) => Number(f.f120_id));
    return new Map(items.map((item) => [item, leerFilas(filas.get(Number(item)) ?? [], item)]));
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
  async function leerUnidades(item) {
    const filas = await leer("API_v2_ItemsUnidadesMedida", `f120_id=${item}`);
    return filas.filter((f) => Number(f.f120_id_cia ?? 1) === 1 && Number(f.f120_id) === Number(item))
      .map((f) => ({ um: texto(f.f122_id_unidad).toUpperCase(), factor: Number(f.f122_factor) }))
      .filter((u) => u.um && u.factor > 0)
      .sort((a, b) => a.factor - b.factor || a.um.localeCompare(b.um));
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

  return { envioActivo, leerCambios, leerPrecios, leerPreciosLista, leerIcoLista, leerComprasVivas, leerUnidades, leerCostosBodega, publicar };
}
