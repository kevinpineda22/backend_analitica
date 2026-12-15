-- Liquidador de precios: reglas por grupo e historial de publicaciones.
-- Correr UNA vez, ANTES de desplegar el backend. No toca las tablas de la réplica.

CREATE SCHEMA IF NOT EXISTS liquidador;

CREATE TABLE IF NOT EXISTS liquidador.politicas (
  grupo           text PRIMARY KEY,
  margen          numeric NOT NULL CHECK (margen BETWEEN 0 AND 95),
  minimo          numeric NOT NULL CHECK (minimo BETWEEN 0 AND 95),
  merma           numeric NOT NULL CHECK (merma BETWEEN 0 AND 95),
  redondeo        integer NOT NULL CHECK (redondeo BETWEEN 1 AND 10000),
  actualizado_por text NOT NULL,
  actualizado_en  timestamptz NOT NULL DEFAULT now(),
  CHECK (minimo <= margen)
);

CREATE TABLE IF NOT EXISTS liquidador.publicaciones (
  id               uuid PRIMARY KEY,
  item             text NOT NULL,
  descripcion      text NOT NULL,
  fecha_activacion date NOT NULL,
  -- simulada: el envío está apagado. incierta: SIESA no contestó claro.
  -- sin_confirmar: SIESA aceptó, pero al releer el precio no apareció.
  estado           text NOT NULL CHECK (estado IN ('enviando','simulada','confirmada','sin_confirmar','rechazada','incierta')),
  costo_promedio   numeric,
  ultimo_costo     numeric,
  iva              numeric NOT NULL,
  lineas           jsonb NOT NULL,
  motivo           text,
  detalle          text,
  plano            jsonb NOT NULL,
  respuesta        jsonb,
  usuario_id       text NOT NULL,
  usuario_email    text,
  creado_en        timestamptz NOT NULL DEFAULT now(),
  actualizado_en   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS publicaciones_item_idx ON liquidador.publicaciones (item, creado_en DESC);
CREATE INDEX IF NOT EXISTS publicaciones_creado_idx ON liquidador.publicaciones (creado_en DESC);
-- Dos personas no pueden estar publicando el mismo producto a la vez.
CREATE UNIQUE INDEX IF NOT EXISTS publicaciones_en_curso_idx ON liquidador.publicaciones (item) WHERE estado = 'enviando';
