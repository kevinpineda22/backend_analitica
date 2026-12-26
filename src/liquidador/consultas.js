/* Consultas del liquidador a Postgres: maestro, compras, caja e historial propio. */

import { gunzipSync, gzipSync } from "node:zlib";
import { DIMENSIONES, texto } from "./reglas.js";

const ESQUEMA = "merkahorro_siesa";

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
      BTRIM(idtipoinventario) AS "codigoTipo",
      BTRIM(indestado) = '1' AS activo,
      -- SIESA marca la baja en dos criterios distintos, y no siempre en los dos.
      (COALESCE("EST-ESTADO", '') ILIKE 'DES%' OR COALESCE("024-ESTADO DEL ITEM", '') ILIKE 'INA%') AS descodificado,
      COALESCE("EST-ESTADO", '') ILIKE 'ALM%' AS almacen,
      NULLIF(GREATEST(costopromuni, 0), 0)::float8 AS "costoPromedio",
      NULLIF(GREATEST(ultimocostounitario, 0), 0)::float8 AS "ultimoCosto",
      -- Sin estrenar: ninguna de sus referencias se ha vendido ni comprado. Solo se usa si SIESA no dice cuándo se
      -- creó (leerCreados). No se mira el código: Carnes crea con números bajos (18045, 2026-12-22).
      bool_and(fechaultimaventa IS NULL AND fechaultimacompra IS NULL) OVER (PARTITION BY LTRIM(BTRIM(item), '0')) AS nuevo
    FROM ${ESQUEMA}.dimitems
    ORDER BY LTRIM(BTRIM(item), '0'),
      GREATEST(COALESCE(fechaultimaventa, '1900-01-01'), COALESCE(fechaultimaentrada, '1900-01-01'), COALESCE(fechaultimasalida, '1900-01-01')) DESC,
      fechaultimacompra DESC NULLS LAST, referencia DESC
  )`;
const VENDIBLE = `activo AND tipo ILIKE 'INVENTARIO%' AND NOT almacen`;

/** Todos los productos que cumplen los filtros. El orden, el margen y la página los pone el servicio. */
export async function consultarCatalogo(pool, filtros) {
  const valores = [];
  const usar = (v) => `$${valores.push(v)}`;
  const donde = [VENDIBLE];
  const palabras = texto(filtros.q).split(/\s+/).filter(Boolean).slice(0, 8);
  if (palabras.length === 1 && /^\d+$/.test(palabras[0])) {
    const codigo = usar(palabras[0].replace(/^0+(?=\d)/, ""));
    // «45» encuentra el 18045: quien busca se sabe el final del código. Con un solo dígito saldría medio maestro.
    const enCodigo = palabras[0].length > 1 ? `item LIKE '%' || ${codigo} || '%'` : `item = ${codigo}`;
    donde.push(`(${enCodigo} OR descripcion ILIKE '%' || ${codigo} || '%')`);
  } else {
    for (const p of palabras) donde.push(`descripcion ILIKE ${usar(`%${p.replace(/[\\%_]/g, "\\$&")}%`)}`);
  }
  if (filtros.items) donde.push(`item = ANY(${usar(filtros.items)}::text[])`);
  // Los descodificados solo aparecen si se los busca por nombre o código.
  else if (!palabras.length) donde.push("NOT descodificado");
  for (const campo of Object.keys(DIMENSIONES)) {
    if (texto(filtros[campo])) donde.push(`${campo} = ${usar(texto(filtros[campo]))}`);
  }
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT item, descripcion, grupo, subgrupo, proveedor, marca, negocio, unidad, tipo, descodificado, nuevo, "costoPromedio", "ultimoCosto"
    FROM maestro WHERE ${donde.join(" AND ")}`, valores);
  return rows;
}

/**
 * El maestro entero, para la lista: `productos`, los que se liquidan; `fuera`, los códigos que están pero no se liquidan
 * (inactivos, descodificados, de almacén); y `tipos`, qué tipo de inventario es cada código de SIESA. Cada código es de un solo tipo
 * y un solo IVA: se comparó con SIESA en 7.666 productos (2026-12-22).
 */
export async function consultarMaestro(pool) {
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT item, descripcion, grupo, subgrupo, proveedor, marca, negocio, unidad, tipo, "codigoTipo", descodificado, nuevo, "costoPromedio", "ultimoCosto",
      COALESCE(${VENDIBLE} AND NOT descodificado, false) AS "enLista"
    FROM maestro`);
  return {
    productos: rows.filter((r) => r.enLista !== false).map(({ enLista: _enLista, codigoTipo: _codigo, ...p }) => p),
    fuera: rows.filter((r) => r.enLista === false).map((r) => r.item),
    tipos: Object.fromEntries(rows.filter((r) => r.codigoTipo).map((r) => [r.codigoTipo, r.tipo])),
  };
}

/** Último día en que se publicó un precio de cada presentación. */
export async function consultarLiquidados(pool) {
  const { rows } = await pool.query(`
    SELECT item, linea->>'um' AS um, MAX(creado_en AT TIME ZONE 'America/Bogota')::date::text AS dia
    FROM liquidador.publicaciones, jsonb_array_elements(lineas) AS linea
    WHERE estado IN ('confirmada', 'sin_confirmar') GROUP BY item, linea->>'um'`);
  return rows;
}

export async function consultarItem(pool, item) {
  const { rows } = await pool.query(`WITH ${MAESTRO}
    SELECT item, descripcion, grupo, subgrupo, proveedor, negocio, unidad, tipo, descodificado, activo, nuevo, "costoPromedio", "ultimoCosto"
    FROM maestro WHERE item = $1`, [item]);
  return rows[0] ?? null;
}

/** Qué bodegas vendieron cada producto desde `desde` (primer día de un mes). */
export async function consultarVendidos(pool, bodegas, desde) {
  const { rows } = await pool.query(`
    SELECT item, array_agg(bodega) AS bodegas FROM (
      SELECT item, bodega FROM ${ESQUEMA}.ventas_pdv_resumen_item_mensual
      WHERE mes >= $1::date AND bodega = ANY($2::text[]) GROUP BY item, bodega HAVING SUM(ventas) > 0
    ) v GROUP BY item`, [desde, bodegas]);
  return rows;
}

/**
 * Precio de LISTA con que la caja hizo la última venta de cada presentación en cada tienda: el
 * detalle lo guarda antes de la rebaja, y el de un P6 es el del paquete entero. Coincidió con SIESA en 54 de 60 productos;
 * los otros 6 habían cambiado de precio después de esa venta (2026-12-16). Va sin unir
 * con el maestro: unidas, Postgres elige un plan que tarda más de 90 s.
 */
export async function consultarPreciosCaja(pool, bodegas, desde) {
  const { rows } = await pool.query(`
    SELECT DISTINCT ON (id_item, bodega, unidad_medida) LTRIM(BTRIM(id_item), '0') AS item, BTRIM(bodega) AS bodega, UPPER(BTRIM(unidad_medida)) AS um,
           factor::float8 AS factor, precio_unit_det::float8 AS precio, COALESCE(ico_vlr_uni, 0)::float8 AS ico, fecha_docto::text AS fecha
    FROM ${ESQUEMA}.ventas_pdv_detalle
    WHERE fecha_docto >= $1::date AND cantidad > 0 AND precio_unit_det > 0 AND factor > 0 AND BTRIM(bodega) = ANY($2::text[])
    ORDER BY id_item, bodega, unidad_medida, fecha_docto DESC, fecha_ts_creacion DESC`, [desde, bodegas]);
  return rows;
}

/** Costo por renglón de una compra. Los valores en pesos sin IVA; ICO, IBUA e IPCU hacen parte del costo. */
const COMPRA = `fecha::date::text AS fecha, documento, BTRIM(razon_social_proveedor) AS proveedor, BTRIM(um) AS um,
           cantidad::float8 AS cantidad, valor_bruto_local::float8 AS bruto, COALESCE(valor_dsctos_local, 0)::float8 AS descuentos,
           COALESCE(vlr_imp_ico, 0)::float8 AS ico,
           (COALESCE(vlr_imp_ibuaa, 0) + COALESCE(vlr_imp_ipcu, 0))::float8 AS otros`;

/* Entran las facturas (CEA) y los documentos soporte (DSE), que es como llega buena parte
   del Fruver. Sin anuladas ni bonificadas (bruto 0: no dicen el costo). */
const COMPRA_VALIDA = `LEFT(UPPER(documento), 3) IN ('CEA', 'DSE') AND estado <> 'Anulado' AND cantidad > 0 AND valor_bruto_local > 0`;

/**
 * La última compra de cada producto y la última de un día ANTERIOR, en ese orden.
 * Es el costo con que se liquida. El `ultimocostounitario` del maestro no sirve: junta las
 * compras de Villahermosa en todos los negocios y coincidió con el Excel de Compras en 26 de 192 productos
 * de Fruver; la última compra, en 179 (2026-12-16).
 */
export async function consultarUltimasCompras(pool, bodegasSoloCarnes) {
  // Las bodegas de `bodegasSoloCarnes` cuentan solo para los productos de Carnes (el mismo criterio que `negocio` en el maestro).
  const { rows } = await pool.query(`
    WITH carnes AS (
      SELECT DISTINCT LTRIM(BTRIM(item), '0')::int AS item FROM ${ESQUEMA}.dimitems
      WHERE desctipoinventario ILIKE '%CARNES%' AND LTRIM(BTRIM(item), '0') ~ '^[0-9]+$'
    )
    SELECT DISTINCT ON (item, orden) item::text AS item, ${COMPRA}
    FROM (
      SELECT *, DENSE_RANK() OVER (PARTITION BY item ORDER BY fecha::date DESC) AS orden
      FROM ${ESQUEMA}.compras
      WHERE ${COMPRA_VALIDA} AND (BTRIM(bodega) <> ALL($1::text[]) OR item = ANY(ARRAY(SELECT item FROM carnes)))
    ) c
    WHERE orden <= 2 ORDER BY item, orden, fecha::date DESC, id DESC`, [bodegasSoloCarnes]);
  return rows;
}

/**
 * Compras desde `desde` para saber el costo de cada tienda y de cada proveedor: los dos últimos días de compra de cada
 * bodega y todo lo de la última semana del producto. Son unas 50.000 filas: van como listas, con los proveedores aparte.
 * `filas`: [item, bodega, posición del proveedor, fecha, documento, costo, ICO], de la más nueva a la más vieja.
 */
export async function consultarComprasPorTienda(pool, desde) {
  const { rows } = await pool.query(`
    SELECT item, bodega, proveedor, dia::text AS fecha, documento, costo::float8, ico::float8 FROM (
      SELECT DISTINCT ON (item, bodega, proveedor, dia, ROUND(costo)) * FROM (
        SELECT id, item::text AS item, BTRIM(bodega) AS bodega, BTRIM(razon_social_proveedor) AS proveedor, fecha::date AS dia, documento,
               ROUND(((valor_bruto_local - COALESCE(valor_dsctos_local, 0) + COALESCE(vlr_imp_ico, 0) + COALESCE(vlr_imp_ibuaa, 0) + COALESCE(vlr_imp_ipcu, 0)) / cantidad)::numeric, 2) AS costo,
               ROUND((COALESCE(vlr_imp_ico, 0) / cantidad)::numeric, 4) AS ico,
               DENSE_RANK() OVER (PARTITION BY item, bodega ORDER BY fecha::date DESC) AS orden, MAX(fecha::date) OVER (PARTITION BY item) AS ultima
        FROM ${ESQUEMA}.compras WHERE ${COMPRA_VALIDA} AND fecha >= $1::date
      ) c WHERE orden <= 2 OR dia > ultima - 7
      ORDER BY item, bodega, proveedor, dia, ROUND(costo), id DESC
    ) d ORDER BY dia DESC, id DESC`, [desde]);
  const posiciones = new Map();
  const filas = rows.map((c) => {
    if (!posiciones.has(c.proveedor)) posiciones.set(c.proveedor, posiciones.size);
    return [c.item, c.bodega, posiciones.get(c.proveedor), c.fecha, c.documento, c.costo, c.ico];
  });
  return { proveedores: [...posiciones.keys()], filas };
}

/** Cuándo se cargó cada parte de la réplica: `{ compras, maestros, ventas_pdv_dia }`. La hora se guarda en la de Colombia, sin zona: leída tal cual, en Vercel (UTC) daba 5 horas menos. */
export async function consultarCargas(pool) {
  const { rows } = await pool.query(`SELECT flujo, ultima_sync AT TIME ZONE 'America/Bogota' AS hasta FROM ${ESQUEMA}.sync_state WHERE flujo IN ('compras', 'maestros', 'ventas_pdv_dia')`);
  return Object.fromEntries(rows.map((r) => [r.flujo, r.hasta]));
}

/** Últimas compras de un producto, la más reciente primero. */
export async function consultarCompras(pool, item, bodegasFuera, soloBodega = null) {
  const { rows } = await pool.query(`
    SELECT ${COMPRA}
    FROM ${ESQUEMA}.compras
    WHERE item = $1::int AND ${COMPRA_VALIDA} AND BTRIM(bodega) <> ALL($2::text[]) AND ($3::text IS NULL OR BTRIM(bodega) = $3::text)
    ORDER BY fecha::date DESC, id DESC LIMIT 12`, [item, bodegasFuera, soloBodega]);
  return rows;
}

/**
 * ICO que cobró la caja en los últimos 7 días, por lista y presentación. El
 * detalle de caja es enorme: tiene su propio tope de tiempo.
 */
export async function consultarIcoCaja(pool, item) {
  const cliente = await pool.connect();
  let falla;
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
    // Si ni el ROLLBACK responde, la conexión no sirve más: se descarta en vez de devolverla.
    await cliente.query({ text: "ROLLBACK", query_timeout: 5000 }).catch((sinRespuesta) => { falla = sinRespuesta; });
    throw error;
  } finally {
    cliente.release(falla);
  }
}

/* ── Tablas propias (sql/001_liquidador_precios.sql) ───────────────────────── */

export async function consultarPolitica(pool, grupo) {
  const { rows } = await pool.query(`
    SELECT margen::float8, minimo::float8, redondeo, actualizado_por AS "actualizadoPor", actualizado_en AS "actualizadoEn"
    FROM liquidador.politicas WHERE grupo = $1`, [grupo]);
  return rows[0] ?? null;
}

/** Reglas guardadas por grupo: `{ "41-LICORES": { margen: 22, minimo: 12, redondeo: 50 } }`. */
export async function consultarPoliticas(pool) {
  const { rows } = await pool.query("SELECT grupo, margen::float8, minimo::float8, redondeo FROM liquidador.politicas");
  return Object.fromEntries(rows.map(({ grupo, ...regla }) => [grupo, regla]));
}

export async function guardarPolitica(pool, grupo, p, usuario) {
  await pool.query(`
    INSERT INTO liquidador.politicas (grupo, margen, minimo, merma, redondeo, actualizado_por)
    VALUES ($1, $2, $3, 0, $4, $5)
    ON CONFLICT (grupo) DO UPDATE SET margen = EXCLUDED.margen, minimo = EXCLUDED.minimo, merma = EXCLUDED.merma,
      redondeo = EXCLUDED.redondeo, actualizado_por = EXCLUDED.actualizado_por, actualizado_en = now()`,
  [grupo, p.margen, p.minimo, p.redondeo, usuario]);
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
    WHERE $1::text IS NULL OR item = $1 ORDER BY creado_en DESC LIMIT 500`, [item]);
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

/** Una lectura ya resumida por otra copia del servidor, si es de la misma carga y de hace menos de 3 horas. */
export async function consultarLectura(pool, clave, marca, minutos = 180) {
  const { rows } = await pool.query(`
    SELECT datos FROM liquidador.lecturas WHERE clave = $1 AND marca = $2 AND leida > now() - make_interval(mins => $3)`, [`gz/${clave}`, marca, minutos]);
  return rows[0] ? JSON.parse(gunzipSync(Buffer.from(rows[0].datos.gz, "base64"))) : null;
}

/** Va comprimida: son hasta 5 MB que así viajan en medio. La clave `gz/…` es para no pisarse con la versión anterior, que guardaba sin comprimir. */
export async function guardarLectura(pool, clave, marca, datos) {
  await pool.query(`
    INSERT INTO liquidador.lecturas (clave, marca, datos) VALUES ($1, $2, $3::jsonb)
    ON CONFLICT (clave) DO UPDATE SET marca = EXCLUDED.marca, datos = EXCLUDED.datos, leida = now()`, [`gz/${clave}`, marca, JSON.stringify({ gz: gzipSync(JSON.stringify(datos), { level: 4 }).toString("base64") })]);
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
