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

export async function consultarFiltros(pool) {
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT ARRAY_AGG(DISTINCT grupo ORDER BY grupo) FILTER (WHERE grupo IS NOT NULL) AS grupos,
           ARRAY_AGG(DISTINCT subgrupo ORDER BY subgrupo) FILTER (WHERE subgrupo IS NOT NULL) AS subgrupos,
           ARRAY_AGG(DISTINCT proveedor ORDER BY proveedor) FILTER (WHERE proveedor IS NOT NULL) AS proveedores
    FROM maestro WHERE ${VENDIBLE} AND NOT descodificado`);
  const f = rows[0] ?? {};
  return { grupos: f.grupos ?? [], subgrupos: f.subgrupos ?? [], proveedores: f.proveedores ?? [] };
}

/** Cambio de costo que ya vale la pena mirar: último costo 2 % distinto del promedio. */
const CAMBIO = {
  subio: `"ultimoCosto" > "costoPromedio" * 1.02`,
  bajo: `"ultimoCosto" < "costoPromedio" * 0.98`,
};

export async function consultarCatalogo(pool, filtros) {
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
  for (const campo of ["grupo", "subgrupo", "proveedor"]) {
    if (texto(filtros[campo])) donde.push(`${campo} = ${usar(texto(filtros[campo]))}`);
  }
  const cambio = Object.hasOwn(CAMBIO, filtros.cambio) ? CAMBIO[filtros.cambio] : null;
  if (cambio) donde.push(cambio);
  const pagina = Math.min(Math.max(Math.trunc(Number(filtros.pagina)) || 1, 1), 1000);
  // Con filtro de cambio, primero lo que se compró más recientemente: es lo que hay que liquidar.
  const orden = cambio ? "ultima_compra DESC NULLS LAST, item" : "descripcion, item";
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT item, descripcion, grupo, subgrupo, proveedor, unidad, tipo, descodificado,
           "costoPromedio", "ultimoCosto", ultima_compra::text AS "ultimaCompra"
    FROM maestro WHERE ${donde.join(" AND ")}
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
