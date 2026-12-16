# Consulta de las compras de hoy en Connekta

El liquidador toma como costo la **última compra** de cada producto. Esas compras
salen de la base (`merkahorro_siesa.compras`), que se carga **una vez al día, a las
8:00 a. m.**: lo que se compra hoy aparece mañana. Con esta consulta el liquidador
lee de SIESA las compras de los últimos días y siempre usa la más nueva.

Sin ella todo funciona igual, solo que con las compras de la última carga. La
pantalla lo dice: "Compras cargadas hasta…" en vez de "Compras de SIESA al día".

> ⚠️ **A VALIDAR en Connekta.** Este SQL no se corrió. Son tablas ya usadas en otras
> consultas, pero los nombres `f470_rowid`, `f470_rowid_item_ext`, `f470_rowid_bodega`,
> `f121_rowid_item` y `f350_id_cia` son supuestos. Lo que importa es que salgan
> estas columnas, con estos nombres.

- **Nombre:** `merkahorro_liquidador_compras`
- **Credenciales:** asignarla al consumidor de `CONNI_KEY` / `CONNI_TOKEN`. Editar la
  consulta borra esa asignación: hay que volver a hacerla o responde 401.

```sql
SELECT LTRIM(RTRIM(B.f150_id)) AS Bodega, I.f120_id AS Item, LTRIM(RTRIM(D.f350_id_tipo_docto)) AS Tipo, D.f350_consec_docto AS Nro, D.f350_fecha AS Fecha, M.f470_cant_base AS Cantidad, M.f470_costo_prom_uni AS Costo, M.f470_rowid AS Movimiento
FROM dbo.t470_cm_movto_invent AS M
INNER JOIN dbo.t350_co_docto_contable AS D ON D.f350_rowid = M.f470_rowid_docto
INNER JOIN dbo.t121_mc_items_extensiones AS E ON E.f121_rowid = M.f470_rowid_item_ext
INNER JOIN dbo.t120_mc_items AS I ON I.f120_rowid = E.f121_rowid_item
INNER JOIN dbo.t150_mc_bodegas AS B ON B.f150_rowid = M.f470_rowid_bodega
WHERE D.f350_id_cia = 1 AND D.f350_fecha >= DATEADD(day, -3, CAST(GETDATE() AS date)) AND LTRIM(RTRIM(D.f350_id_tipo_docto)) IN ('CEA', 'DSE') AND D.f350_ind_estado <> 2 AND M.f470_cant_base > 0 AND LTRIM(RTRIM(B.f150_id)) <> '00201'
ORDER BY M.f470_rowid DESC OFFSET 0 ROWS
```

| Columna | Para qué |
|---|---|
| `Item`, `Bodega` | El producto. La bodega 00201 (Villahermosa) no se liquida acá. |
| `Tipo`, `Nro`, `Fecha` | El documento, por ejemplo DSE-00032872. |
| `Cantidad`, `Costo` | Costo por unidad de inventario, sin IVA y con ICO. En la base coincide con el valor neto de la compra en 13.534 de 13.969 renglones de diciembre. |
| `Movimiento` | Desempata dos compras del mismo producto el mismo día. |

**Cómo probarla:** la mandarina extra (5065) debe dar el mismo costo que el Excel de
Compras. El servidor guarda la respuesta 10 minutos: después de asignarla puede
tardar eso en notarse.
