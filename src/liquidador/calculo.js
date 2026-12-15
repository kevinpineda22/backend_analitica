/* =============================================================================
   Cálculo del liquidador de precios

   GEMELO de Pagina-web_React/src/pages/liquidador_precios/calculo.js: el front
   simula con estas cuentas y el backend las repite antes de publicar. Si cambia
   uno, cambia el otro (los dos corren la misma tabla de casos).

   Medido contra SIESA el 2026-12-15:
   - El precio de lista INCLUYE IVA e ICO (24.240 de 24.240 renglones de caja).
   - El IVA se calcula sobre el precio sin ICO.
   - El costo de SIESA (promedio y último) NO trae IVA, pero SÍ trae el ICO
     adentro. Por eso la venta se compara también CON ICO: restarlo de un solo
     lado hunde el margen de las cervezas o infla el de los cigarrillos.

       venta sin IVA = (precio − ICO) / (1 + IVA) + ICO
       utilidad      = venta sin IVA − costo
       margen        = utilidad / venta sin IVA
   ============================================================================= */

export class ErrorCalculo extends Error {}

const numero = (valor, nombre, { min = 0, max = 1e9 } = {}) => {
  const vacio = valor == null || typeof valor === "boolean" || (typeof valor === "string" && !valor.trim());
  const n = vacio ? NaN : Number(valor);
  if (!Number.isFinite(n)) throw new ErrorCalculo(`${nombre}: ingrese un número.`);
  if (n < min || n > max) throw new ErrorCalculo(`${nombre}: debe estar entre ${min} y ${max}.`);
  return n;
};

const redondear = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Costo que se liquida: lo que se pierde por merma lo paga lo que sí se vende. */
export function costoConMerma(costo, merma = 0) {
  const base = numero(costo, "Costo", { min: 0.01 });
  return base / (1 - numero(merma, "Merma", { max: 95 }) / 100);
}

/** Qué deja un precio de venta. `costo` e `ico` van en la misma presentación que el precio. */
export function desglosar({ precio, costo, iva, ico = 0 }) {
  const p = numero(precio, "Precio", { min: 0.01 });
  const c = numero(costo, "Costo", { min: 0.01 });
  const tasa = numero(iva, "IVA", { max: 100 });
  const consumo = numero(ico, "ICO");
  if (consumo >= p) throw new ErrorCalculo("El ICO no puede ser mayor o igual al precio.");
  const sinIva = (p - consumo) / (1 + tasa / 100) + consumo;
  const utilidad = sinIva - c;
  return {
    sinIva: redondear(sinIva),
    valorIva: redondear(p - sinIva),
    utilidad: redondear(utilidad),
    margen: redondear((utilidad / sinIva) * 100),
  };
}

/**
 * Precio de venta que cumple el objetivo, redondeado hacia ARRIBA: redondear
 * hacia abajo dejaría el margen por debajo de lo pedido.
 * @param {"margen"|"recargo"} metodo margen = % sobre la venta; recargo = % sobre el costo.
 */
export function sugerir({ costo, iva, ico = 0, metodo = "margen", objetivo, redondeo = 50 }) {
  const c = numero(costo, "Costo", { min: 0.01 });
  const tasa = numero(iva, "IVA", { max: 100 });
  const consumo = numero(ico, "ICO");
  const paso = numero(redondeo, "Redondeo", { min: 1, max: 10000 });
  if (!Number.isInteger(paso)) throw new ErrorCalculo("El redondeo debe ser un número entero de pesos.");
  if (consumo >= c) throw new ErrorCalculo("El ICO es mayor que el costo: revise el valor del impuesto.");
  let sinIva;
  if (metodo === "margen") {
    sinIva = c / (1 - numero(objetivo, "Margen objetivo", { max: 95 }) / 100);
  } else if (metodo === "recargo") {
    sinIva = c * (1 + numero(objetivo, "Recargo", { max: 1000 }) / 100);
  } else {
    throw new ErrorCalculo("El método de liquidación no es válido.");
  }
  const bruto = (sinIva - consumo) * (1 + tasa / 100) + consumo;
  return Math.ceil(bruto / paso - 1e-9) * paso;
}
