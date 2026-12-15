/* Consultas del liquidador a Postgres: maestro, compras, caja e historial propio. */

import { texto } from "./reglas.js";

const ESQUEMA = "merkahorro_siesa";
export const POR_PAGINA = 25;

/* `dimitems` guarda una fila por REFERENCIA y quedan vivas las viejas: 27.641
   filas para 23.714 ítems, 724 con costos distintos entre sí (2026-12-15). Se
   toma la del último movimiento. El ítem viene con ceros a la izquierda. */
const MAESTRO = `
  maestro AS (
    SELECT DISTINCT ON (LTRIM(BTRIM(item), '0'))
      LTRIM(BTRIM(item), '0') AS item,
      BTRIM(descripcion) AS descripcion,
      NULLIF(BTRIM("001-GRUPO"), '') AS grupo,
      NULLIF(BTRIM("002-SUBGRUPO"), '') AS subgrupo,
      NULLIF(BTRIM("003-PROVEEDOR"), '') AS proveedor,
      NULLIF(BTRIM("004-MARCA"), '') AS marca,
      -- El tipo de inventario coincide con la unidad de negocio de la caja en los
      -- 15.678 productos vendidos (2026-12-15), y lo tienen también los no vendidos.
      CASE WHEN desctipoinventario ILIKE '%FRUVER%' THEN 'Fruver' WHEN desctipoinventario ILIKE '%CARNES%' THEN 'Carnes' ELSE 'Abarrotes' END AS negocio,
      NULLIF(BTRIM(idunimedidainv), '') AS unidad,
      BTRIM(desctipoinventario) AS tipo,
      BTRIM(indestado) = '1' AS activo,
      COALESCE("EST-ESTADO", '') ILIKE 'DES%' AS descodificado,
      COALESCE("EST-ESTADO", '') ILIKE 'ALM%' AS almacen,
      NULLIF(GREATEST(costopromuni, 0), 0)::float8 AS "costoPromedio",
      NULLIF(GREATEST(ultimocostounitario, 0), 0)::float8 AS "ultimoCosto",
      fechaultimacompra::date AS ultima_compra
    FROM ${ESQUEMA}.dimitems
    ORDER BY LTRIM(BTRIM(item), '0'),
      GREATEST(COALESCE(fechaultimaventa, '1900-01-01'), COALESCE(fechaultimaentrada, '1900-01-01'), COALESCE(fechaultimasalida, '1900-01-01')) DESC,
      fechaultimacompra DESC NULLS LAST, referencia DESC
  )`;
const VENDIBLE = `activo AND tipo ILIKE 'INVENTARIO%' AND NOT almacen`;

/** Cambio de costo que ya vale la pena mirar: último costo 2 % distinto del promedio. */
const CAMBIO = {
  subio: `"ultimoCosto" > "costoPromedio" * 1.02`,
  bajo: `"ultimoCosto" < "costoPromedio" * 0.98`,
};
const condicionDe = (cambio) => (Object.hasOwn(CAMBIO, cambio) ? CAMBIO[cambio] : null);

/** Filtros del listado: columna del maestro → nombre de su lista de opciones. */
const DIMENSIONES = { negocio: "negocios", proveedor: "proveedores", marca: "marcas", grupo: "grupos", subgrupo: "subgrupos" };

/**
 * Opciones de cada filtro con cuántos productos tiene. Cada lista se acota con los
 * OTROS filtros elegidos, no con el propio: así se puede cambiar de marca sin quitarla.
 * `soloItems` limita a esos códigos.
 */
export async function consultarFiltros(pool, filtros = {}, soloItems = null) {
  const valores = [];
  const usar = (v) => `$${valores.push(v)}`;
  const donde = [VENDIBLE, "NOT descodificado", condicionDe(filtros.cambio), soloItems && `item = ANY(${usar(soloItems)}::text[])`].filter(Boolean);
  const elegidos = Object.keys(DIMENSIONES).filter((campo) => texto(filtros[campo]))
    .map((campo) => ({ campo, condicion: `${campo} = ${usar(texto(filtros[campo]))}` }));
  const opciones = Object.entries(DIMENSIONES).map(([campo, lista]) => {
    const otros = elegidos.filter((e) => e.campo !== campo).map((e) => e.condicion);
    return `SELECT '${lista}' AS filtro, ${campo} AS valor, COUNT(*)::int AS total FROM vendibles
      WHERE ${[`${campo} IS NOT NULL`, ...otros].join(" AND ")} GROUP BY ${campo}`;
  });
  const { rows } = await pool.query(`WITH ${MAESTRO},
    vendibles AS MATERIALIZED (SELECT ${Object.keys(DIMENSIONES).join(", ")} FROM maestro WHERE ${donde.join(" AND ")})
    ${opciones.join(" UNION ALL ")} ORDER BY valor`, valores);
  const salida = Object.fromEntries(Object.values(DIMENSIONES).map((lista) => [lista, []]));
  for (const { filtro, valor, total } of rows) salida[filtro].push({ valor, total });
  return salida;
}

/* Lo ya liquidado: hay un precio publicado después de la última compra. El costo
   promedio tarda en alcanzar al último, así que sin esto un producto recién
   liquidado seguiría encabezando la lista de los que subieron. */
const LIQUIDADOS = `
  liquidados AS (
    SELECT item, MAX(creado_en AT TIME ZONE 'America/Bogota')::date AS dia
    FROM liquidador.publicaciones WHERE estado IN ('confirmada', 'sin_confirmar') GROUP BY item
  )`;

/** `soloItems`: códigos permitidos, en el orden en que deben salir. */
export async function consultarCatalogo(pool, filtros, soloItems = null) {
  const valores = [];
  const usar = (v) => `$${valores.push(v)}`;
  const donde = [VENDIBLE];
  const palabras = texto(filtros.q).split(/\s+/).filter(Boolean).slice(0, 8);
  if (palabras.length === 1 && /^\d+$/.test(palabras[0])) {
    const codigo = usar(palabras[0].replace(/^0+(?=\d)/, ""));
    donde.push(`(item = ${codigo} OR descripcion ILIKE '%' || ${codigo} || '%')`);
  } else {
    for (const p of palabras) donde.push(`descripcion ILIKE ${usar(`%${p.replace(/[\\%_]/g, "\\$&")}%`)}`);
  }
  // Los descodificados solo aparecen si se los busca por nombre o código.
  if (!palabras.length) donde.push("NOT descodificado");
  for (const campo of Object.keys(DIMENSIONES)) {
    if (texto(filtros[campo])) donde.push(`${campo} = ${usar(texto(filtros[campo]))}`);
  }
  const cambio = condicionDe(filtros.cambio);
  if (cambio) donde.push(cambio);
  const permitidos = soloItems && usar(soloItems);
  if (permitidos) donde.push(`item = ANY(${permitidos}::text[])`);
  const pagina = Math.min(Math.max(Math.trunc(Number(filtros.pagina)) || 1, 1), 1000);
  // Con filtro de cambio, primero lo que se compró más recientemente: es lo que hay que liquidar.
  const liquidado = "(dia IS NOT NULL AND dia >= COALESCE(ultima_compra, dia))";
  const orden = permitidos ? `${liquidado}, ARRAY_POSITION(${permitidos}::text[], item)`
    : cambio ? `${liquidado}, ultima_compra DESC NULLS LAST, item` : "descripcion, item";
  const { rows } = await pool.query(`WITH ${MAESTRO}, ${LIQUIDADOS}
    SELECT item, descripcion, grupo, subgrupo, proveedor, unidad, tipo, descodificado,
           "costoPromedio", "ultimoCosto", ultima_compra::text AS "ultimaCompra",
           CASE WHEN ${liquidado} THEN dia::text END AS liquidado
    FROM maestro LEFT JOIN liquidados USING (item) WHERE ${donde.join(" AND ")}
    ORDER BY ${orden}
    LIMIT ${POR_PAGINA + 1} OFFSET ${(pagina - 1) * POR_PAGINA}`, valores);
  return { items: rows.slice(0, POR_PAGINA), hayMas: rows.length > POR_PAGINA, pagina };
}

export async function consultarItem(pool, item) {
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT item, descripcion, grupo, subgrupo, proveedor, unidad, tipo, descodificado, activo,
           "costoPromedio", "ultimoCosto", ultima_compra::text AS "ultimaCompra"
    FROM maestro WHERE item = $1`, [item]);
  return rows[0] ?? null;
}

/**
 * Venta de este mes y el anterior, para el margen real. `impuestos` junta IVA e
 * ICO; el ICO se separa en la respuesta con la tasa de IVA del ítem.
 */
export async function consultarVentas(pool, items, desde) {
  const { rows } = await pool.query(`
    SELECT item, SUM(ventas)::float8 AS ventas, SUM(costo)::float8 AS costo, SUM(impuestos)::float8 AS impuestos
    FROM ${ESQUEMA}.ventas_pdv_resumen_item_mensual
    WHERE mes >= $1::date AND item = ANY($2::text[])
    GROUP BY item`, [desde, items]);
  return rows;
}

/**
 * Lo mismo para todo lo que se vende, con su grupo: de acá salen los de margen
 * bajo. Son dos consultas a propósito: unidas en una, Postgres calcula mal
 * cuántas filas hay y recorre una tabla entera por cada fila de la otra
 * (más de 90 s contra 8 s por separado, medido el 2026-12-15).
 */
export async function consultarVentasVendibles(pool, desde) {
  const { rows: productos } = await pool.query(`WITH ${MAESTRO} SELECT item, tipo, grupo FROM maestro WHERE ${VENDIBLE} AND NOT descodificado`);
  const { rows: ventas } = await pool.query(`
    SELECT item, SUM(ventas)::float8 AS ventas, SUM(costo)::float8 AS costo, SUM(impuestos)::float8 AS impuestos
    FROM ${ESQUEMA}.ventas_pdv_resumen_item_mensual WHERE mes >= $1::date GROUP BY item`, [desde]);
  const porItem = new Map(ventas.map((v) => [v.item, v]));
  return productos.filter((p) => porItem.has(p.item)).map((p) => ({ ...porItem.get(p.item), ...p }));
}

export async function consultarTipos(pool, items) {
  const { rows } = await pool.query(`WITH ${MAESTRO} SELECT item, tipo FROM maestro WHERE item = ANY($1::text[])`, [items]);
  return rows;
}

/** Últimas entradas de almacén. Sin anuladas ni bonificadas (bruto 0: no dicen el costo). */
export async function consultarCompras(pool, item) {
  const { rows } = await pool.query(`
    SELECT fecha::date::text AS fecha, documento, BTRIM(razon_social_proveedor) AS proveedor, BTRIM(um) AS um,
           cantidad::float8 AS cantidad, valor_bruto_local::float8 AS bruto, COALESCE(valor_dsctos_local, 0)::float8 AS descuentos,
           COALESCE(vlr_imp_ico, 0)::float8 AS ico,
           (COALESCE(vlr_imp_ibuaa, 0) + COALESCE(vlr_imp_ipcu, 0))::float8 AS otros
    FROM ${ESQUEMA}.compras
    WHERE item = $1::int AND UPPER(documento) LIKE 'CEA%' AND estado <> 'Anulado'
      AND cantidad > 0 AND valor_bruto_local > 0 AND fecha >= now() - interval '12 months'
    ORDER BY fecha DESC, id DESC LIMIT 12`, [item]);
  return rows;
}

/**
 * ICO que cobró la caja en los últimos 7 días, por lista y presentación. El
 * detalle de caja es enorme: tiene su propio tope de tiempo.
 */
export async function consultarIcoCaja(pool, item) {
  const cliente = await pool.connect();
  try {
    // SET LOCAL dentro de la transacción: un SET suelto queda pegado en el pooler.
    await cliente.query("BEGIN READ ONLY");
    await cliente.query("SET LOCAL statement_timeout = '15s'");
    const { rows } = await cliente.query(`
      SELECT DISTINCT ON (id_lista_precio, UPPER(BTRIM(unidad_medida)))
             BTRIM(id_lista_precio) AS lista, UPPER(BTRIM(unidad_medida)) AS um, COALESCE(ico_vlr_uni, 0)::float8 AS ico
      FROM ${ESQUEMA}.ventas_pdv_detalle
      WHERE id_item = $1 AND fecha_docto >= CURRENT_DATE - 7 AND cantidad > 0
      ORDER BY id_lista_precio, UPPER(BTRIM(unidad_medida)), fecha_docto DESC`, [item]);
    await cliente.query("COMMIT");
    return rows;
  } catch (error) {
    await cliente.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    cliente.release();
  }
}

/* ── Tablas propias (sql/001_liquidador_precios.sql) ───────────────────────── */

export async function consultarPolitica(pool, grupo) {
  const { rows } = await pool.query(`
    SELECT margen::float8, minimo::float8, merma::float8, redondeo, actualizado_por AS "actualizadoPor", actualizado_en AS "actualizadoEn"
    FROM liquidador.politicas WHERE grupo = $1`, [grupo]);
  return rows[0] ?? null;
}

/** Margen mínimo de los grupos que ya tienen regla: `{ "41-LICORES": 12 }`. */
export async function consultarMinimos(pool) {
  const { rows } = await pool.query("SELECT grupo, minimo::float8 FROM liquidador.politicas");
  return Object.fromEntries(rows.map((r) => [r.grupo, r.minimo]));
}

export async function guardarPolitica(pool, grupo, p, usuario) {
  await pool.query(`
    INSERT INTO liquidador.politicas (grupo, margen, minimo, merma, redondeo, actualizado_por)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (grupo) DO UPDATE SET margen = EXCLUDED.margen, minimo = EXCLUDED.minimo, merma = EXCLUDED.merma,
      redondeo = EXCLUDED.redondeo, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()`,
  [grupo, p.margen, p.minimo, p.merma, p.redondeo, usuario]);
}

const PUBLICACION = `id, item, descripcion, fecha_activacion::text AS "fechaActivacion", estado, lineas, motivo, detalle,
  costo_promedio::float8 AS "costoPromedio", ultimo_costo::float8 AS "ultimoCosto", iva::float8 AS iva,
  usuario_email AS usuario, creado_en AS "creadoEn"`;

export async function consultarPublicacion(pool, id) {
  const { rows } = await pool.query(`SELECT ${PUBLICACION} FROM liquidador.publicaciones WHERE id = $1`, [id]);
  return rows[0] ?? null;
}

export async function listarPublicaciones(pool, { item = null } = {}) {
  const { rows } = await pool.query(`
    SELECT ${PUBLICACION} FROM liquidador.publicaciones
    WHERE $1::text IS NULL OR item = $1 ORDER BY creado_en DESC LIMIT 100`, [item]);
  return rows;
}

/** Fechas con precios que llegaron a SIESA, de la semana pasada en adelante. */
export async function consultarFechasDeCambio(pool, desde) {
  const { rows } = await pool.query(`
    SELECT fecha_activacion::text AS fecha FROM liquidador.publicaciones
    WHERE fecha_activacion >= $1::date AND estado IN ('confirmada', 'sin_confirmar')
    GROUP BY fecha_activacion ORDER BY fecha_activacion`, [desde]);
  return rows.map((r) => r.fecha);
}

export async function consultarCambiosDelDia(pool, fecha) {
  const { rows } = await pool.query(`
    SELECT item, descripcion, lineas FROM liquidador.publicaciones
    WHERE fecha_activacion = $1::date AND estado IN ('confirmada', 'sin_confirmar') ORDER BY creado_en`, [fecha]);
  return rows;
}

/** Guarda la publicación ANTES de llamar a SIESA. Lanza 23505 si el id se repite o hay otra en curso. */
export async function crearPublicacion(pool, p) {
  // Una función que se cortó a mitad de camino dejaría el producto trabado.
  await pool.query(`
    UPDATE liquidador.publicaciones SET estado = 'incierta', actualizado_en = now(),
      detalle = 'El envío se interrumpió antes de saber la respuesta de SIESA.'
    WHERE item = $1 AND estado = 'enviando' AND creado_en < now() - interval '10 minutes'`, [p.item]);
  await pool.query(`
    INSERT INTO liquidador.publicaciones (id, item, descripcion, fecha_activacion, estado, costo_promedio, ultimo_costo, iva,
      lineas, motivo, plano, usuario_id, usuario_email)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11::jsonb, $12, $13)`,
  [p.id, p.item, p.descripcion, p.fechaActivacion, p.estado, p.costoPromedio, p.ultimoCosto, p.iva,
    JSON.stringify(p.lineas), p.motivo || null, JSON.stringify(p.plano), p.usuarioId, p.usuarioEmail]);
}

export async function cerrarPublicacion(pool, id, { estado, detalle = null, respuesta }) {
  await pool.query(`
    UPDATE liquidador.publicaciones
    SET estado = $2, detalle = $3, respuesta = COALESCE($4::jsonb, respuesta), actualizado_en = now()
    WHERE id = $1`, [id, estado, detalle, respuesta === undefined ? null : JSON.stringify(respuesta)]);
}
