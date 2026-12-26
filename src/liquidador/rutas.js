/* Rutas del liquidador de precios, montadas en /api/liquidador-precios. */

import { timingSafeEqual } from "node:crypto";
import express from "express";
import { respuestaError } from "../http.js";
import { ErrorCalculo } from "./calculo.js";
import { guardarPolitica, listarPublicaciones } from "./consultas.js";
import { ErrorSolicitud, hoyEnColombia, leerItem, leerItems, leerPolitica, leerPublicacion, leerTiendas, SEDES, texto } from "./reglas.js";
import { crearServicio, EXACTOS_POR_PEDIDO, LOTE_POR_PEDIDO } from "./servicio.js";
import { crearSiesa, ErrorSiesa } from "./siesa.js";

/** Un solo permiso: quien entra al liquidador también publica en SIESA. */
export const RUTA_LIQUIDADOR = "/liquidador-precios";

const NO_INSTALADO = "Falta instalar el historial del liquidador.";

/**
 * La tarea programada de Vercel (`crons` en vercel.json), que manda `Authorization: Bearer CRON_SECRET`. Va aparte del
 * liquidador porque no hay una persona con sesión. Sin la clave configurada no atiende a nadie.
 */
export function tareaLiquidador(pool, { siesa = crearSiesa(), clave = process.env.CRON_SECRET } = {}) {
  const servicio = crearServicio({ pool, siesa });
  const esperado = Buffer.from(`Bearer ${clave}`);
  return async (request, response) => {
    response.set("Cache-Control", "no-store");
    if (!texto(clave)) return response.status(503).json({ ok: false, error: "Falta configurar CRON_SECRET." });
    const recibido = Buffer.from(request.get("authorization") ?? "");
    if (recibido.length !== esperado.length || !timingSafeEqual(recibido, esperado)) return response.status(401).json({ ok: false, error: "No autorizado." });
    const inicio = Date.now();
    try {
      const data = { ...await servicio.preparar(), segundos: Math.round((Date.now() - inicio) / 1000) };
      console.log("[liquidador] datos preparados:", JSON.stringify(data));
      return response.json({ ok: true, data });
    } catch (error) {
      return respuestaError(response, error, "No fue posible preparar los datos del liquidador.");
    }
  };
}

export function rutasLiquidador(pool, { siesa = crearSiesa() } = {}) {
  const router = express.Router();
  const servicio = crearServicio({ pool, siesa });

  // Precios y costos en vivo: nunca desde una copia del navegador.
  router.use((_request, response, next) => { response.set("Cache-Control", "no-store"); next(); });

  const responder = (mensaje, accion) => async (request, response) => {
    try {
      response.json({ ok: true, data: await accion(request) });
    } catch (error) {
      if (error instanceof ErrorSolicitud) return response.status(error.status).json({ ok: false, error: error.message });
      if (error instanceof ErrorCalculo) return response.status(400).json({ ok: false, error: error.message });
      if (error instanceof ErrorSiesa) {
        console.error(mensaje, error.message, error.cause?.message ?? "");
        return response.status(502).json({ ok: false, error: error.message });
      }
      if (error?.code === "42P01" || error?.code === "3F000") return response.status(503).json({ ok: false, error: NO_INSTALADO });
      return respuestaError(response, error, mensaje, "Intente de nuevo en un momento.");
    }
  };

  /**
   * Con `?avance=1` responde por líneas: primero `{"paso":…}` a medida que lee y, al final, lo mismo que sin avance.
   * El estado HTTP ya salió: si algo falla, lo dice la última línea.
   */
  const conAvance = (mensaje, accion) => async (request, response) => {
    if (request.query.avance !== "1") return responder(mensaje, (r) => accion(r))(request, response);
    const linea = (cuerpo) => { if (!response.writableEnded && !response.destroyed) response.write(`${JSON.stringify(cuerpo)}\n`); };
    response.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no" });
    linea({ paso: "inicio" });
    const ultima = { status: () => ultima, json: linea };
    await responder(mensaje, (r) => accion(r, linea))(request, ultima);
    response.end();
  };

  const itemDe = (request) => {
    const item = leerItem(request.params.item);
    if (!item) throw new ErrorSolicitud("El código del producto no es válido.");
    return item;
  };

  router.get("/tiendas", (_request, response) => response.json({ ok: true, data: SEDES.map(({ lista, nombre, negocios, aparte }) => ({ lista, nombre, negocio: negocios?.join(" y ") ?? null, aparteEn: aparte ?? null })) }));
  router.get("/filtros", responder("No fue posible consultar los filtros.", (r) => servicio.filtros(r.query)));
  router.get("/items", conAvance("No fue posible consultar el catálogo.", (r, avisar) => servicio.catalogo(r.query, avisar)));
  router.get("/compras", responder("No fue posible consultar las compras.", (r) => servicio.validarCompras(r.query)));
  router.get("/lote", responder("No fue posible preparar la liquidación.", (r) => servicio.lote(leerItems(r.query.items, LOTE_POR_PEDIDO), r.query.tienda)));
  router.get("/precios", responder("No fue posible consultar los precios.", (r) => servicio.exactos(leerItems(r.query.items, EXACTOS_POR_PEDIDO))));
  router.get("/items/:item", responder("No fue posible consultar el producto.", (r) => servicio.ficha(itemDe(r), r.query.tienda)));
  router.get("/items/:item/precios", responder("No fue posible consultar los precios.", (r) =>
    servicio.precios(itemDe(r), { sedes: leerTiendas(r.query.tienda) })));

  router.put("/politicas", responder("No fue posible guardar las reglas del grupo.", async (r) => {
    const grupo = texto(r.body?.grupo);
    if (!grupo || grupo.length > 200) throw new ErrorSolicitud("Falta el grupo.");
    const politica = leerPolitica(r.body);
    await guardarPolitica(pool, grupo, politica, r.usuario.email || r.usuario.userId);
    return { ...politica, guardada: true };
  }));

  router.get("/publicaciones", responder("No fue posible consultar el historial.", (r) =>
    listarPublicaciones(pool, { item: r.query.item ? leerItem(r.query.item) : null })));
  router.get("/etiquetas", responder("No fue posible consultar las etiquetas.", (r) => servicio.etiquetas(texto(r.query.fecha))));
  router.post("/publicaciones", responder("No fue posible publicar los precios.", (r) =>
    servicio.publicar(leerPublicacion(r.body, hoyEnColombia()), r.usuario)));
  router.post("/publicaciones/:id/verificar", responder("No fue posible verificar la publicación.", (r) => {
    if (!/^[0-9a-f-]{36}$/i.test(r.params.id)) throw new ErrorSolicitud("La publicación no es válida.");
    return servicio.verificar(r.params.id);
  }));

  return router;
}
