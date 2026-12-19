export function normalizeNeighborhoodIdentity(value: string) {
  const name = String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  // Planilhas usam também "Novo Jockey". Não confundir com "Jockey" isolado.
  return name.replace(/\bnovo (?:jockey|joquey)\b/g, "novo joquei");
}

/** Centro can occur in several regions, so its region can be configured explicitly. */
export function isCentroNeighborhood(value: string) {
  const name = normalizeNeighborhoodIdentity(value);
  return /^(?:(?:campos(?: dos goytacazes)?|sjb|sao joao da barra|sfi|sao francisco de itabapoana) )?centro$/.test(name);
}

/** Neighborhoods where the customer may constrain automatic selection by region. */
export function supportsNeighborhoodRegion(value: string) {
  const name = normalizeNeighborhoodIdentity(value);
  return /^(?:campos(?: dos goytacazes)? )?(?:parque leopoldina|novo joquei)$/.test(name) || isCentroNeighborhood(name);
}
