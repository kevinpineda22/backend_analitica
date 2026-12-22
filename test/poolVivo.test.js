import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { PoolVivo } from "../src/config/poolVivo.js";

/** Un Postgres mínimo: acepta la conexión y contesta cada consulta. `enmudecer` deja las abiertas sin responder y sin cerrarse. */
async function servidorFalso(t) {
  const mensaje = (tipo, cuerpo) => { const b = Buffer.alloc(5 + cuerpo.length); b.write(tipo, 0); b.writeInt32BE(4 + cuerpo.length, 1); cuerpo.copy(b, 5); return b; };
  const listo = mensaje("Z", Buffer.from("I"));
  const abiertas = new Set();
  let total = 0;
  const servidor = net.createServer((socket) => {
    const estado = { muda: false, saludo: false, socket };
    abiertas.add(estado);
    total++;
    socket.on("error", () => {});
    socket.on("data", (datos) => {
      if (estado.muda) return;
      if (!estado.saludo) { estado.saludo = true; socket.write(Buffer.concat([mensaje("R", Buffer.from([0, 0, 0, 0])), listo])); return; }
      if (datos[0] === 0x51) socket.write(Buffer.concat([mensaje("C", Buffer.from("SELECT 0\0")), listo]));
    });
  });
  await new Promise((r) => { servidor.listen(0, "127.0.0.1", r); });
  const pool = new PoolVivo({ host: "127.0.0.1", port: servidor.address().port, user: "u", database: "d", password: "p", ssl: false, max: 1, query_timeout: 400, connectionTimeoutMillis: 5000 });
  t.after(() => { for (const { socket } of abiertas) socket.destroy(); servidor.close(); });
  return { pool, enmudecer: () => { for (const e of abiertas) e.muda = true; }, conexiones: () => total };
}
const pausa = (ms) => new Promise((r) => { setTimeout(r, ms); });

test("si la conexión murió mientras estaba libre, se cambia por otra y nadie se entera", async (t) => {
  const { pool, enmudecer, conexiones } = await servidorFalso(t);
  await pool.query("SELECT 1");
  await pausa(2100);
  enmudecer();
  // Dos a la vez, con una sola conexión: antes las dos quedaban colgadas.
  await Promise.all([pool.query("SELECT 2"), pool.query("SELECT 3")]);
  assert.equal(conexiones(), 2);
  await pool.end();
});

test("si muere a mitad de una consulta, esa falla y las siguientes andan", async (t) => {
  const { pool, enmudecer, conexiones } = await servidorFalso(t);
  await pool.query("SELECT 1");
  enmudecer();
  await assert.rejects(pool.query("SELECT 2"), /timeout/i);
  await pool.query("SELECT 3");
  const cliente = await pool.connect();
  await cliente.query("SELECT 4");
  cliente.release();
  assert.equal(conexiones(), 2);
  await pool.end();
});
