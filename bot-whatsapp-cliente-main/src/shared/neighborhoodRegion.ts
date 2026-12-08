function normalizedNeighborhoodName(value: string) {
  const name = String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return name;
}

/** Centro can occur in several regions, so its region can be configured explicitly. */
export function isCentroNeighborhood(value: string) {
  const name = normalizedNeighborhoodName(value);
  return /^(?:(?:campos(?: dos goytacazes)?|sjb|sao joao da barra|sfi|sao francisco de itabapoana) )?centro$/.test(name);
}

/** Neighborhoods where the customer may constrain automatic selection by region. */
export function supportsNeighborhoodRegion(value: string) {
  const name = normalizedNeighborhoodName(value);
  return isCentroNeighborhood(value) || /^(?:(?:campos(?: dos goytacazes)?) )?parque leopoldina$/.test(name);
}
