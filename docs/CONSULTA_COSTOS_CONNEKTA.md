# Consulta de las compras recientes en Connekta

El liquidador toma como costo la **última compra** de cada producto. Esas compras salen de la base
(`merkahorro_siesa.compras`), que se carga **una vez al día**: lo que se compra hoy aparece mañana. Con esta
consulta, que escribió María José (Compras), el liquidador lee de SIESA las de los últimos días y usa la más nueva.

Si falla o tarda más de 12 segundos, todo sigue con las compras de la última carga, y la pantalla lo dice:
"Compras cargadas hasta…" en vez de "Compras de SIESA al día".

- **Nombre:** `merkahorro_compras_marginador`
- **Días:** `DATEADD(DAY, -3, …)`. Con 30 son 49.470 renglones en 50 páginas y más de 4 minutos (2026-12-16);
  el servidor acepta hasta 12 páginas de 1.000. Lo más viejo ya está en la base.
- **Final:** `ORDER BY M.f470_rowid OFFSET 0 ROWS`, sin `;`. Sin ese orden SIESA repite renglones entre páginas y
  se salta otros (2.069 de 49.470); sin el `OFFSET` responde error 500.

| Columna | Para qué |
|---|---|
| `Item`, `Bodega` | El producto. La bodega 00201 (Villahermosa) no se liquida acá. |
| `Documento`, `Fecha` | La compra, por ejemplo DSE-00032872. |
| `Costo_promedio_uni` | **El costo que se usa**: por unidad de inventario, sin IVA y con ICO. |
| `Valor_subtotal_local`, `Vlr_imp_*` | Saber si es bonificada (0) y cuánto ICO lleva. |
| `RowIdMovimiento` | Desempata dos compras del mismo producto el mismo día. |

> ⚠️ **`Valor_subtotal_local`, `Valor_neto_local` y los impuestos NO son por unidad si se compró en paquete.**
> Se dividen por `f470_cant_base`, que en esas compras cuenta paquetes: el jabón Protex (12334, P3) da $6.972 y la
> unidad cuesta $2.324. `Costo_promedio_uni` sí es por unidad: en 47.388 renglones es igual al subtotal más impuestos
> o difiere exactamente por el tamaño del paquete (1.554 casos).

Comparado con la base el 2026-12-16: mismo costo en los productos cuya última compra es el mismo documento, y 600
productos con una compra de ese día que la base todavía no tenía; en 89 el costo cambiaba más de 2 %.
