/* =============================================================================
   API de analítica — punto de entrada

   Vercel detecta este archivo como la app Express (exporta `default`). No crear
   `index.js`, `server.js` ni `app.js` dentro de `src/`: Vercel podría tomar uno
   de esos como entrada en lugar de este.

   Los datos salen de `merkahorro_siesa.ventas_pdv_resumen_*` (POS),
   `merkahorro_siesa.ventas_comerciales_*` (CFE/VMF) y
   `merkahorro_siesa.compras_resumen_*` (compras) y
   `merkahorro_siesa.ventas_pdv_resumen_cajeras` (cajas), que refresca y
   reconcilia el workflow `postgrest_post.yml` del repo Pagina-web_React.
   
   ============================================================================= */

import "dotenv/config";
import process from "node:process";
import cors from "cors";
import express from "express";
import { requiereModulo } from "./src/auth/middleware.js";
import { modoAuth } from "./src/auth/permisos.js";
import { crearResolverAcceso } from "./src/auth/supabaseAuth.js";
import { origenesPermitidos, originPermitido } from "./src/config/cors.js";
import { pool, postgresConfigurado } from "./src/config/db.js";
import { rutasComercial } from "./src/comercial/rutas.js";
import { rutasCajas } from "./src/cajas/rutas.js";
import { rutasCompras } from "./src/compras/rutas.js";
import { respuestaError } from "./src/http.js";
import { rutasCategorias } from "./src/categorias/rutas.js";
import { rutasClientes } from "./src/clientes/rutas.js";
import { rutasDiarias } from "./src/diarias/rutas.js";
import { rutasInventario } from "./src/inventario/rutas.js";
import { rutasItems } from "./src/items/rutas.js";
import { rutasLiquidador, RUTA_LIQUIDADOR, tareaLiquidador } from "./src/liquidador/rutas.js";
import { rutasPos } from "./src/pos/rutas.js";

const allowedOrigins = origenesPermitidos(process.env.POWER_BI_ALLOWED_ORIGINS);
const modo = modoAuth(process.env.ANALITICA_AUTH);
const resolverAcceso = crearResolverAcceso({
  url: process.env.SUPABASE_URL,
  anonKey: process.env.SUPABASE_ANON_KEY,
});

console.log(`[auth] ANALITICA_AUTH=${modo}`);

export const app = express();

app.disable("x-powered-by");
app.use(cors({
  origin(origin, callback) {
    try {
      callback(null, originPermitido(origin, allowedOrigins));
    } catch {
      callback(null, false);
    }
  },
}));
app.use(express.json({ limit: "32kb" }));

/* `private`, NUNCA `public`: con datos detrás de un token, una respuesta
   guardada en el CDN de Vercel se le serviría a cualquiera sin pasar por el
   middleware de acceso. Va cada ruta por separado porque Express compara por
   segmento: "/api/analitica" NO cubre "/api/analitica-comercial". */
const cachePrivado = (_request, response, next) => {
  response.set("Cache-Control", "private, max-age=60");
  next();
};
app.use("/api/analitica", cachePrivado);
app.use("/api/analitica-comercial", cachePrivado);
app.use("/api/analitica-compras", cachePrivado);
app.use("/api/analitica-cajas", cachePrivado);
app.use("/api/analitica-items", cachePrivado);
app.use("/api/analitica-diaria", cachePrivado);
app.use("/api/analitica-categorias", cachePrivado);
app.use("/api/analitica-clientes", cachePrivado);
app.use("/api/analitica-inventario", cachePrivado);

app.get("/", (_request, response) => {
  response.json({
    ok: true,
    servicio: "API de analitica",
    configuracion: {
      postgres: postgresConfigurado,
      cors: allowedOrigins.length > 0,
    },
  });
});

app.get(["/api", "/api/salud"], async (_request, response) => {
  try {
    const result = await pool.query("SELECT NOW() AS ahora");
    response.json({
      ok: true,
      data: {
        servicio: "API de analitica",
        ahora: result.rows[0].ahora,
      },
    });
  } catch (error) {
    respuestaError(response, error, "PostgreSQL no esta disponible.");
  }
});

app.use(
  "/api/analitica",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasPos(pool),
);

/* Ver ventas comerciales exige el permiso de su pantalla, también cuando las
   pide el selector "POS + CFE/VMF" del tablero POS (solo lo ven los admin, y
   los admin pasan igual). */
app.use(
  "/api/analitica-comercial",
  requiereModulo("/ventas-comerciales", { modo, resolverAcceso }),
  rutasComercial(pool),
);

app.use(
  "/api/analitica-compras",
  requiereModulo("/analitica-compras", { modo, resolverAcceso }),
  rutasCompras(pool),
);

/* Cajas es una pestaña de Ventas POS: quien ve POS ve sus cajas. */
app.use(
  "/api/analitica-cajas",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasCajas(pool),
);

/* Ítems también es una pestaña de Ventas POS. */
app.use(
  "/api/analitica-items",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasItems(pool),
);

/* Ventas diarias (corte día / semana / mes / año), otra pestaña de Ventas POS. */
app.use(
  "/api/analitica-diaria",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasDiarias(pool),
);

/* Categorías y árbol de ventas, otra pestaña de Ventas POS. Lee el agregado
   `ventas_pdv_resumen_dimension_mensual`: instalarlo y cargarlo ANTES. */
app.use(
  "/api/analitica-categorias",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasCategorias(pool),
);

/* Segmentación de clientes, otra pestaña de Ventas POS. Lee el agregado
   `ventas_pdv_resumen_cliente_mensual`: instalarlo y cargarlo ANTES. */
app.use(
  "/api/analitica-clientes",
  requiereModulo("/power-bi", { modo, resolverAcceso }),
  rutasClientes(pool),
);

/* Inventario por sede: módulo propio de la Analítica, con su permiso
   (/analitica-inventarios), no una pestaña de Ventas POS. Lee la foto diaria
   `inventario_bodega_diario` (workflow inventario_bodegas del front). */
app.use(
  "/api/analitica-inventario",
  requiereModulo("/analitica-inventarios", { modo, resolverAcceso }),
  rutasInventario(pool),
);

/* Liquidador de precios. SIEMPRE en `enforce`, aunque ANALITICA_AUTH esté en
   `report`: acá se cambian los precios que cobra la caja. */
app.use(
  "/api/liquidador-precios",
  requiereModulo(RUTA_LIQUIDADOR, { modo: "enforce", resolverAcceso }),
  rutasLiquidador(pool),
);

/* Tarea programada: lee lo pesado antes de que alguien entre. Se protege con CRON_SECRET. */
app.get("/api/tareas/liquidador-precios", tareaLiquidador(pool));

app.use((_request, response) => {
  response.status(404).json({ ok: false, error: "Ruta no encontrada." });
});

export default app;
