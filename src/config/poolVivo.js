import pg from "pg";

/** Una conexión que se usó hace menos que esto se da por viva. */
const RECIENTE_MS = 2000;
const TOPE_PRUEBA_MS = 3000;

/**
 * Un pool que no entrega conexiones muertas. Vercel pausa la instancia entre pedidos y mientras tanto la conexión se
 * puede cortar sin aviso: al volver, la consulta esperaba una respuesta que no iba a llegar y, con una sola conexión,
 * todo lo demás quedaba detrás (el liquidador no abrió en 4 minutos, 2026-12-22). Acá se prueba antes y, si no
 * contesta, se cambia por otra.
 */
export class PoolVivo extends pg.Pool {
  #usadas = new WeakMap();

  constructor(opciones) {
    super(opciones);
    this.on("release", (_error, cliente) => this.#usadas.set(cliente, Date.now()));
  }

  /** `pool.query` también pasa por acá, con `listo`. */
  connect(listo) {
    const cliente = this.#conectar();
    if (!listo) return cliente;
    cliente.then((c) => listo(undefined, c, c.release), (error) => listo(error, undefined, () => {}));
    return undefined;
  }

  async #conectar() {
    for (;;) {
      const cliente = await super.connect();
      const usada = this.#usadas.get(cliente);
      if (usada === undefined || Date.now() - usada < RECIENTE_MS) return cliente;
      try {
        await cliente.query({ text: "SELECT 1", query_timeout: TOPE_PRUEBA_MS });
        return cliente;
      } catch (error) {
        console.error("Conexion de PostgreSQL sin respuesta, se cambia por otra:", error.message);
        cliente.release(error);
      }
    }
  }
}
