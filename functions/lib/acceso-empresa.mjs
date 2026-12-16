/**
 * Lo que una IA externa puede ver de una empresa — compartido entre
 * Deluquito (responderDeluquito, Gemini) y el conector MCP para Claude
 * (functions/mcp/). Un solo lugar a propósito: si mañana se agrega a
 * empresas/{rut} un campo que no es contabilidad (un precio negociado, una
 * bandera de cobro), basta con NO agregarlo acá para que ninguno de los dos
 * canales lo exponga.
 *
 * Este archivo SÍ se versiona (a diferencia de importador-core.mjs, que es
 * una copia generada desde scripts/lib/).
 */

/** Recorta empresas/{rut} a lo que de verdad es "su contabilidad" — nunca
 *  precios negociados, claves, ni banderas de cobro/administración, que no
 *  son datos financieros del cliente y no tienen por qué pasar por un
 *  modelo externo. */
export function contextoEmpresaParaIA(empresa, meses) {
  const { razonSocial, giro, plan, clienteDesde, trabajadores,
    res, bal, f29, iva, previred, remun, honMes, honTop, prov, cli } = empresa;
  return {
    empresa: razonSocial, giro, plan: plan === "completa" ? "contabilidad completa" : "contabilidad simplificada",
    clienteDesdeDelucco: clienteDesde, trabajadoresConContrato: trabajadores,
    // El eje: la posición i de cada arreglo de abajo corresponde a meses[i].
    meses,
    resultados: res, balance: bal, f29, iva, previred,
    remuneraciones: remun, honorarios: honMes, honorariosPorPersona: honTop,
    principalesProveedores: prov, principalesClientes: cli,
  };
}
