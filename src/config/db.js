import process from "node:process";
import { attachDatabasePool } from "@vercel/functions";
import { PoolVivo } from "./poolVivo.js";

const TOPE_CONSULTA_MS = Number(process.env.POSTGRES_STATEMENT_TIMEOUT || 55000);

export const postgresConfigurado = [
  "POSTGRES_HOST",
  "POSTGRES_DATABASE",
  "POSTGRES_USER",
  "POSTGRES_PASSWORD",
].every((variable) => Boolean(process.env[variable]));

/* Corre en Vercel: cada instancia de la función tiene su propio pool, y el
   Postgres está detrás de un pooler que no es nuestro. Por eso `max: 1`.

   Con una sola conexión, los pedidos simultáneos de una misma instancia hacen
   fila (el tablero pide el período y el año anterior a la vez). La espera de
   la conexión era de 10 s: detrás de una consulta de 19 s (filtro por un grupo
   grande con "Todo") el segundo pedido fallaba con "timeout exceeded when
   trying to connect", que el front muestra como "PostgreSQL tardó demasiado".
   Ahora espera lo mismo que una consulta puede durar. */
export const pool = new PoolVivo({
  host: process.env.POSTGRES_HOST,
  port: Number(process.env.POSTGRES_PORT || 5432),
  database: process.env.POSTGRES_DATABASE || "postgres",
  user: process.env.POSTGRES_USER,
  password: process.env.POSTGRES_PASSWORD,
  ssl: process.env.POSTGRES_SSLMODE === "require"
    ? { rejectUnauthorized: false }
    : false,
  max: 1,
  connectionTimeoutMillis: TOPE_CONSULTA_MS,
  // Corto: Vercel espera a que se cierre la conexión libre antes de pausar la instancia (attachDatabasePool).
  idleTimeoutMillis: 5000,
  keepAlive: true,
  statement_timeout: TOPE_CONSULTA_MS,
  // El tope de arriba lo aplica el servidor: si la conexión murió, no llega nunca. Este lo aplica el proceso.
  query_timeout: TOPE_CONSULTA_MS + 5000,
  options: "-c max_parallel_workers_per_gather=0",
  application_name: "merkahorro_powerbi_api",
});

attachDatabasePool(pool);

pool.on("error", (error) => {
  console.error("Conexion inactiva de PostgreSQL terminada:", error.message);
});
