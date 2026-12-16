-- Lecturas pesadas de la réplica ya resumidas, compartidas entre las copias del servidor.
-- Cada copia de Vercel arranca sin memoria y releerlas le toma unos 25 s; de acá, 1 o 2.
-- Se puede correr antes o después de desplegar: sin la tabla todo funciona igual, más lento.
-- Es una copia descartable: se puede vaciar cuando sea.

CREATE TABLE IF NOT EXISTS liquidador.lecturas (
  clave text PRIMARY KEY,
  -- De qué día y de qué carga de compras salió: si alguna cambia, se vuelve a leer.
  marca text NOT NULL,
  leida timestamptz NOT NULL DEFAULT now(),
  datos jsonb NOT NULL
);
