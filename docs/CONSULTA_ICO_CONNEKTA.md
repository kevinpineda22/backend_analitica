# Consulta del ICO de las listas de precios en Connekta

Sirve para leer el impuesto al consumo (ICO) guardado junto a cada precio, que la
consulta estándar `API_v2_ItemsPrecios` no trae. El liquidador lo envía por el
conector 265127 y sin esto no hay forma de comprobarlo.

- **Nombre en Connekta:** `merkahorro__precios_ico` (con DOBLE guion bajo).
- **Credenciales:** `CONNI_KEY` / `CONNI_TOKEN`. Editar la consulta borra el
  consumidor asignado: hay que volver a asignarlo o responde 401.
- **Tabla:** `t127_mc_items_precios_imp` (verificada el 2026-12-15). Tiene
  `f127_id_cia`, `f127_rowid_item_precio`, `f127_id_llave_impuesto` y
  `f127_valor_impuesto`.
- Trae solo productos que alguna vez tuvieron un impuesto en su precio, las listas
  de las tiendas y las 3 fechas más recientes de cada presentación.
- `Impuesto` y `Valor` vacíos = ese precio quedó SIN impuesto.
- Lo modificado más recientemente sale primero: lo recién publicado está en la
  primera página.

Connekta no acepta `;` ni comentarios, y exige `ORDER BY ... OFFSET 0 ROWS`.

```sql
SELECT
    p.Item,
    p.Descripcion,
    p.Lista,
    p.UM,
    p.Precio,
    p.FechaActivacion,
    p.FechaInactivacion,
    p.Modificado,
    p.RowidPrecio,
    p.Orden,
    imp.f127_id_llave_impuesto AS Impuesto,
    imp.f127_valor_impuesto AS Valor
FROM (
    SELECT
        i.f120_id AS Item,
        i.f120_descripcion AS Descripcion,
        pr.f126_id_cia AS Cia,
        pr.f126_id_lista_precio AS Lista,
        pr.f126_id_unidad_medida AS UM,
        pr.f126_precio AS Precio,
        pr.f126_fecha_activacion AS FechaActivacion,
        pr.f126_fecha_inactivacion AS FechaInactivacion,
        COALESCE(pr.f126_fecha_ts_actualizacion, pr.f126_fecha_ts_creacion) AS Modificado,
        pr.f126_rowid AS RowidPrecio,
        ROW_NUMBER() OVER (
            PARTITION BY pr.f126_id_lista_precio, pr.f126_rowid_item, pr.f126_id_unidad_medida
            ORDER BY pr.f126_fecha_activacion DESC, pr.f126_rowid DESC
        ) AS Orden
    FROM dbo.t126_mc_items_precios AS pr
    INNER JOIN dbo.t120_mc_items AS i
        ON i.f120_id_cia = pr.f126_id_cia
        AND i.f120_rowid = pr.f126_rowid_item
    WHERE pr.f126_id_cia = 1
        AND pr.f126_id_lista_precio IN ('P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08', 'P11', 'P12')
        AND pr.f126_rowid_item IN (
            SELECT pr2.f126_rowid_item
            FROM dbo.t127_mc_items_precios_imp AS t
            INNER JOIN dbo.t126_mc_items_precios AS pr2
                ON pr2.f126_rowid = t.f127_rowid_item_precio
            WHERE t.f127_id_cia = 1
        )
) AS p
LEFT JOIN dbo.t127_mc_items_precios_imp AS imp
    ON imp.f127_id_cia = p.Cia
    AND imp.f127_rowid_item_precio = p.RowidPrecio
WHERE p.Orden <= 3
ORDER BY p.Modificado DESC, p.RowidPrecio DESC, imp.f127_id_llave_impuesto
OFFSET 0 ROWS
```
