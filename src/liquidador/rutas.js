/* Rutas del liquidador de precios, montadas en /api/liquidador-precios. */

import express from "express";
import { puedeVer } from "../auth/permisos.js";
import { respuestaError } from "../http.js";
import { ErrorCalculo } from "./calculo.js";
import { guardarPolitica, listarPublicaciones } from "./consultas.js";
import { ErrorSolicitud, hoyEnColombia, leerItem, leerItems, leerPolitica, leerPublicacion, leerTiendas, SEDES, texto } from "./reglas.js";
import { crearServicio, EXACTOS_POR_PEDIDO, LOTE_POR_PEDIDO } from "./servicio.js";
import { crearSiesa, ErrorSiesa } from "./siesa.js";

/** Permiso para cambiar precios. El de consulta es /liquidador-precios. */
export const RUTA_PUBLICAR = "/liquidador-publicar";
export const RUTAS_LIQUIDADOR = ["/liquidador-precios", RUTA_PUBLICAR];

const NO_INSTALADO = "Falta instalar el historial del liquidador.";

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
      return respuestaError(response, error, mensaje);
    }
  };

  const itemDe = (request) => {
    const item = leerItem(request.params.item);
    if (!item) throw new ErrorSolicitud("El código del producto no es válido.");
    return item;
  };
  const puedePublicar = (request) => puedeVer(request.usuario, RUTA_PUBLICAR);
  const exigirPublicar = (request) => {
    if (!puedePublicar(request)) throw new ErrorSolicitud("Su usuario puede consultar, pero no cambiar precios.", 403);
  };

  router.get("/tiendas", (_request, response) => response.json({ ok: true, data: SEDES.map(({ lista, nombre }) => ({ lista, nombre })) }));
  router.get("/filtros", responder("No fue posible consultar los filtros.", (r) => servicio.filtros(r.query)));
  router.get("/items", responder("No fue posible consultar el catálogo.", (r) => servicio.catalogo(r.query)));
  router.get("/codigos", responder("No fue posible consultar la lista completa.", (r) => servicio.codigos(r.query)));
  router.get("/compras", responder("No fue posible consultar las compras.", (r) => servicio.validarCompras(r.query)));
  router.get("/lote", responder("No fue posible preparar la liquidación.", async (r) => ({
    ...(await servicio.lote(leerItems(r.query.items, LOTE_POR_PEDIDO))), puedePublicar: puedePublicar(r),
  })));
  router.get("/precios", responder("No fue posible consultar los precios.", (r) => servicio.exactos(leerItems(r.query.items, EXACTOS_POR_PEDIDO))));
  router.get("/items/:item", responder("No fue posible consultar el producto.", async (r) => ({
    ...(await servicio.ficha(itemDe(r))), puedePublicar: puedePublicar(r),
  })));
  router.get("/items/:item/precios", responder("No fue posible consultar los precios.", (r) =>
    servicio.precios(itemDe(r), { sedes: leerTiendas(r.query.tienda) })));

  router.put("/politicas", responder("No fue posible guardar las reglas del grupo.", async (r) => {
    exigirPublicar(r);
    const grupo = texto(r.body?.grupo);
    if (!grupo || grupo.length > 200) throw new ErrorSolicitud("Falta el grupo.");
    const politica = leerPolitica(r.body);
    await guardarPolitica(pool, grupo, politica, r.usuario.email || r.usuario.userId);
    return { ...politica, guardada: true };
  }));

  router.get("/publicaciones", responder("No fue posible consultar el historial.", (r) =>
    listarPublicaciones(pool, { item: r.query.item ? leerItem(r.query.item) : null })));
  router.get("/etiquetas", responder("No fue posible consultar las etiquetas.", (r) => servicio.etiquetas(texto(r.query.fecha))));
  router.post("/publicaciones", responder("No fue posible publicar los precios.", (r) => {
    exigirPublicar(r);
    return servicio.publicar(leerPublicacion(r.body, hoyEnColombia()), r.usuario);
  }));
  router.post("/publicaciones/:id/verificar", responder("No fue posible verificar la publicación.", (r) => {
    exigirPublicar(r);
    if (!/^[0-9a-f-]{36}$/i.test(r.params.id)) throw new ErrorSolicitud("La publicación no es válida.");
    return servicio.verificar(r.params.id);
  }));

  return router;
}
